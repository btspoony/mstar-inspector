import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Search } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@design-system";
import { t } from "../../i18n";
import type { SpaBoot } from "../boot";
import { cachedApiJson } from "../query-cache";
import { navigate } from "../router";
import { buildSidebarModel } from "../shell";
import { apiBase } from "../workspace-base";
import { parsePullRequestList, scopedPullRequestsUrl } from "../pages/data";
import type { Theme } from "../theme";

type PaletteItem = {
  id: string;
  label: string;
  tag: string;
  href?: string;
  run?: () => void;
};

const MAX_PR_ITEMS = 8;

export function CommandPalette({
  boot,
  pathname,
  theme,
  onThemeChange,
  onSwitchLocale,
}: {
  boot: SpaBoot;
  pathname: string;
  theme: Theme;
  onThemeChange: (theme: Theme) => void;
  onSwitchLocale: () => void;
}) {
  const locale = boot.locale;
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const openRef = useRef(open);
  openRef.current = open;
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      if (
        !openRef.current &&
        document.querySelector('[role="dialog"], [role="alertdialog"], [data-slot="sheet-content"]') !== null
      ) {
        return;
      }
      setOpen((prev) => !prev);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
  }, [open]);

  const { items, hasCachedPrs } = useMemo<{ items: PaletteItem[]; hasCachedPrs: boolean }>(() => {
    if (!open) return { items: [], hasCachedPrs: false };
    const navItems: PaletteItem[] = buildSidebarModel(boot, pathname).items.map((item) => ({
      id: item.href,
      label: item.label,
      tag: t(locale, "nav.commandPaletteNavGroup"),
      href: item.href,
    }));
    const base = apiBase(pathname);
    const prSnapshot = parsePullRequestList(
      cachedApiJson<unknown>(scopedPullRequestsUrl(base, { kind: "workspace" })).snapshot,
    );
    const prItems: PaletteItem[] = (prSnapshot?.rows ?? []).slice(0, MAX_PR_ITEMS).map((row) => ({
      id: `pr-${row.owner}/${row.repo}/${row.number}`,
      label: `#${row.number}${row.title === "" ? "" : ` ${row.title}`}`,
      tag: `${row.owner}/${row.repo}`,
      href: `${base}/prs?pr=${encodeURIComponent(`${row.owner}/${row.repo}/${row.number}`)}`,
    }));
    const nextTheme: Theme = theme === "dark" ? "light" : "dark";
    const actionTag = t(locale, "nav.commandPaletteActionGroup");
    const actions: PaletteItem[] = [
      {
        id: "action-theme",
        label: `${t(locale, "nav.commandPaletteThemeLabel")}: ${t(locale, nextTheme === "dark" ? "nav.themeDark" : "nav.themeLight")}`,
        tag: actionTag,
        run: () => onThemeChange(nextTheme),
      },
      {
        id: "action-locale",
        label: `${t(locale, "nav.commandPaletteLocaleLabel")}: ${t(locale, "nav.language")}`,
        tag: actionTag,
        run: onSwitchLocale,
      },
    ];
    return { items: [...navItems, ...prItems, ...actions], hasCachedPrs: prItems.length > 0 };
  }, [open, boot, pathname, locale, theme, onThemeChange, onSwitchLocale]);

  const optionDomId = (item: PaletteItem): string => `${listId}-${encodeURIComponent(item.id)}`;

  const normalizedQuery = query.trim().toLowerCase();
  const visible = normalizedQuery === ""
    ? items
    : items.filter(
        (item) =>
          item.label.toLowerCase().includes(normalizedQuery) ||
          item.tag.toLowerCase().includes(normalizedQuery),
      );
  const selectedIndex = visible.length === 0 ? 0 : Math.min(activeIndex, visible.length - 1);

  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [open, selectedIndex]);

  function execute(index: number): void {
    const item = visible[index];
    if (!item) return;
    setOpen(false);
    if (item.href !== undefined) {
      navigate(item.href);
    } else {
      item.run?.();
    }
  }

  function onOptionKeyDown(event: ReactKeyboardEvent<HTMLDivElement>, index: number): void {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (visible.length === 0) return;
      const next = event.key === "ArrowDown"
        ? (index + 1) % visible.length
        : (index - 1 + visible.length) % visible.length;
      setActiveIndex(next);
      listRef.current?.querySelectorAll<HTMLElement>('[data-slot="command-palette-option"]')[next]?.focus();
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      if (event.nativeEvent.isComposing) return;
      event.preventDefault();
      execute(index);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
    }
  }

  function onInputKeyDown(event: ReactKeyboardEvent<HTMLInputElement>): void {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (visible.length === 0 ? 0 : (Math.min(prev, visible.length - 1) + 1) % visible.length));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) =>
        visible.length === 0 ? 0 : (Math.min(prev, visible.length - 1) - 1 + visible.length) % visible.length,
      );
      return;
    }
    if (event.key === "Enter") {
      if (event.nativeEvent.isComposing) return;
      event.preventDefault();
      execute(selectedIndex);
      return;
    }
    if (event.key === "Escape") {
      setOpen(false);
    }
  }

  return (
    <>
      <button
        type="button"
        data-slot="command-palette-trigger"
        aria-label={t(locale, "nav.commandPaletteAria")}
        aria-keyshortcuts="Meta+K Control+K"
        title={t(locale, "nav.commandPaletteAria")}
        onClick={() => setOpen(true)}
        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-(--border-default) bg-(--surface-recessed) px-2 text-xs text-(--text-muted) outline-none hover:text-(--text-primary) focus-visible:ring-2 focus-visible:ring-(--focus-ring)"
      >
        <Search aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="hidden md:inline">{t(locale, "nav.commandPaletteTrigger")}</span>
        <kbd className="hidden rounded border border-(--border-subtle) bg-(--surface-inset) px-1 font-mono text-(--text-faint) md:inline">
          ⌘K
        </kbd>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          data-slot="command-palette-dialog"
          showCloseButton={false}
          aria-describedby={undefined}
          onOpenAutoFocus={(event: Event) => {
            event.preventDefault();
            inputRef.current?.focus();
          }}
          className="top-24 translate-y-0 gap-0 overflow-hidden rounded-lg border-(--border-default) bg-(--surface-overlay) p-0 shadow-(--shadow-pop) sm:max-w-xl"
        >
          <DialogTitle className="sr-only">{t(locale, "nav.commandPaletteAria")}</DialogTitle>
          <div className="flex items-center gap-2 border-b border-(--border-subtle) px-3 py-2.5">
            <Search aria-hidden="true" className="size-4 shrink-0 text-(--text-faint)" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-label={t(locale, "nav.commandPaletteAria")}
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={visible[selectedIndex] ? optionDomId(visible[selectedIndex]) : undefined}
              value={query}
              placeholder={t(locale, "nav.commandPalettePlaceholder")}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={onInputKeyDown}
              className="min-w-0 flex-1 bg-transparent text-sm text-(--text-primary) outline-none placeholder:text-(--text-faint)"
            />
            <kbd className="shrink-0 rounded border border-(--border-subtle) bg-(--surface-inset) px-1.5 font-mono text-xs text-(--text-faint)">
              ESC
            </kbd>
          </div>
          <div ref={listRef} id={listId} role="listbox" aria-label={t(locale, "nav.commandPaletteAria")} className="max-h-72 overflow-y-auto p-1.5">
            {visible.length === 0 ? (
              <div data-slot="command-palette-empty" className="px-3 py-4 text-center text-sm text-(--text-faint)">
                {t(locale, "nav.commandPaletteEmpty")}
              </div>
            ) : (
              visible.map((item, index) => {
                const active = index === selectedIndex;
                return (
                  <div
                    key={item.id}
                    id={optionDomId(item)}
                    role="option"
                    aria-selected={active}
                    tabIndex={active ? 0 : -1}
                    data-active={active ? "true" : undefined}
                    data-slot="command-palette-option"
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setActiveIndex(index)}
                    onFocus={() => {
                      if (index !== selectedIndex) setActiveIndex(index);
                    }}
                    onKeyDown={(event) => onOptionKeyDown(event, index)}
                    onClick={() => execute(index)}
                    className={`flex cursor-pointer items-center justify-between gap-3 rounded-md px-2.5 py-2 text-left text-sm ${
                      active
                        ? "bg-(--surface-inset) text-(--text-primary)"
                        : "text-(--text-secondary) hover:bg-(--surface-inset)"
                    }`}
                  >
                    <span className="min-w-0 truncate">{item.label}</span>
                    <span className="shrink-0 text-xs text-(--text-faint)">{item.tag}</span>
                  </div>
                );
              })
            )}
          </div>
          {!hasCachedPrs ? (
            <div
              data-slot="command-palette-pr-empty"
              role="status"
              aria-live="polite"
              className="border-t border-(--border-subtle) px-3 py-2 text-xs text-(--text-faint)"
            >
              {t(locale, "nav.commandPalettePrEmpty")}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
