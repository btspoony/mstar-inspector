import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Search } from "lucide-react";
import { cn } from "@design-system";
import { t, type Locale } from "../../i18n";

export type SearchableComboboxOption = { value: string; label: string };

export type SearchableComboboxProps = {
  locale: Locale;
  options: readonly SearchableComboboxOption[];
  value: string;
  onChange: (value: string) => void;
  /** Prepends an `""` option (when none is supplied) representing "all". */
  allLabel?: string;
  ariaLabel: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  inputId?: string;
};

function optionId(listboxId: string, index: number): string {
  return `${listboxId}-option-${index}`;
}

function highlightLabel(label: string, query: string): ReactNode {
  const needle = query.trim().toLowerCase();
  const start = needle === "" ? -1 : label.toLowerCase().indexOf(needle);
  if (start === -1) return label;
  const end = start + needle.length;
  return (
    <>
      {label.slice(0, start)}
      <mark className="rounded-xs bg-(--tone-accent-bg) px-0.5 text-(--tone-accent-fg)">
        {label.slice(start, end)}
      </mark>
      {label.slice(end)}
    </>
  );
}

/** Single-select searchable dropdown with optional "all" row and Dawn Brass tokens. */
export function SearchableCombobox({
  locale,
  options,
  value,
  onChange,
  allLabel,
  ariaLabel,
  placeholder,
  disabled = false,
  className,
  inputId,
}: SearchableComboboxProps) {
  const listboxId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);

  const isOpen = !disabled && open;
  const allOptions = useMemo(
    () =>
      allLabel !== undefined && !options.some((option) => option.value === "")
        ? [{ value: "", label: allLabel }, ...options]
        : options,
    [allLabel, options],
  );
  const query = draft ?? "";
  const needle = query.trim().toLowerCase();
  const filtered =
    needle === "" ? allOptions : allOptions.filter((option) => option.label.toLowerCase().includes(needle));
  const selectedLabel =
    value === "" && allLabel !== undefined
      ? allLabel
      : (options.find((option) => option.value === value)?.label ?? value);
  const activeOption = isOpen && activeIndex >= 0 ? filtered[activeIndex] : undefined;

  const closeList = () => {
    setOpen(false);
    setDraft(null);
    setActiveIndex(-1);
  };

  const choose = (next: string) => {
    onChange(next);
    closeList();
  };

  useEffect(() => {
    if (disabled) closeList();
  }, [disabled]);

  useEffect(() => {
    if (!isOpen) return;
    const onOutside = (event: Event) => {
      if (
        rootRef.current !== null &&
        event.target instanceof Node &&
        !rootRef.current.contains(event.target)
      ) {
        setOpen(false);
        setDraft(null);
        setActiveIndex(-1);
      }
    };
    document.addEventListener("pointerdown", onOutside);
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("focusin", onOutside);
    return () => {
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("focusin", onOutside);
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || activeOption === undefined) return;
    const node = document.getElementById(optionId(listboxId, activeIndex));
    if (node !== null && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [isOpen, activeOption, activeIndex, listboxId]);

  return (
    <div ref={rootRef} className={cn("relative min-w-0 w-full", className)} data-slot="searchable-combobox">
      <div
        data-slot="searchable-combobox-trigger"
        data-disabled={String(disabled)}
        className={cn(
          "flex h-(--control-h-md) items-center gap-1.5 rounded-(--radius-control) border border-(--field-border) bg-(--field-bg) px-2.5 transition-colors duration-(--duration-fast) ease-(--ease-out)",
          disabled
            ? "cursor-not-allowed bg-(--surface-inset) opacity-60"
            : "focus-within:border-(--focus-ring) focus-within:ring-2 focus-within:ring-(--focus-ring)",
        )}
      >
        {isOpen ? (
          <Search data-slot="combobox-search-icon" className="size-3.5 shrink-0 text-(--text-faint)" aria-hidden="true" />
        ) : null}
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          autoComplete="off"
          role="combobox"
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-expanded={isOpen}
          aria-controls={listboxId}
          aria-activedescendant={activeOption ? optionId(listboxId, activeIndex) : undefined}
          aria-label={ariaLabel}
          disabled={disabled}
          placeholder={placeholder}
          value={draft ?? selectedLabel}
          className="min-w-0 flex-1 border-0 bg-transparent text-sm text-(--field-fg) outline-none placeholder:text-(--field-placeholder) disabled:cursor-not-allowed"
          onFocus={(event) => {
            if (!disabled) {
              setOpen(true);
              event.currentTarget.select();
            }
          }}
          onClick={() => {
            if (!disabled) setOpen(true);
          }}
          onChange={(event) => {
            if (disabled) return;
            setDraft(event.target.value);
            setOpen(true);
            setActiveIndex(-1);
          }}
          onKeyDown={(event) => {
            if (disabled) return;
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              if (filtered.length === 0) {
                setOpen(true);
                setActiveIndex(-1);
                return;
              }
              if (!isOpen) {
                setOpen(true);
                setActiveIndex(event.key === "ArrowDown" ? 0 : filtered.length - 1);
                return;
              }
              setActiveIndex((index) => {
                const next = index + (event.key === "ArrowDown" ? 1 : -1);
                if (next < 0) return filtered.length - 1;
                if (next >= filtered.length) return 0;
                return next;
              });
              return;
            }
            if (event.key === "Enter") {
              if (!isOpen) return;
              event.preventDefault();
              if (activeOption !== undefined) choose(activeOption.value);
              return;
            }
            if (event.key === "Escape" && isOpen) {
              event.preventDefault();
              event.stopPropagation();
              event.nativeEvent.stopPropagation();
              closeList();
            }
          }}
        />
        <button
          type="button"
          disabled={disabled}
          aria-label={t(locale, "combobox.toggleAria")}
          className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-xs bg-transparent text-(--text-muted) hover:text-(--text-primary) disabled:cursor-not-allowed"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            if (disabled) return;
            if (isOpen) closeList();
            else {
              setOpen(true);
              setActiveIndex(-1);
              inputRef.current?.focus();
            }
          }}
        >
          <ChevronDown
            data-open={String(isOpen)}
            className={cn(
              "size-3.5 transition-transform duration-(--duration-fast) ease-(--ease-out)",
              isOpen && "rotate-180",
            )}
            aria-hidden="true"
          />
        </button>
      </div>

      {isOpen ? (
        <div
          id={listboxId}
          role="listbox"
          aria-label={ariaLabel}
          data-slot="searchable-combobox-listbox"
          className="absolute inset-x-0 top-full z-50 mt-1 max-h-64 overflow-y-auto rounded-lg border border-(--border-strong) bg-(--surface-raised) p-1 shadow-(--shadow-pop)"
          onMouseDown={(event) => event.preventDefault()}
        >
          {filtered.length === 0 ? (
            <div className="px-3 py-4 text-center text-xs text-(--text-muted)">
              {t(locale, "combobox.noResults")}
            </div>
          ) : (
            filtered.map((option, index) => {
              const selected = option.value === value;
              return (
                <button
                  key={`${option.value}-${index}`}
                  id={optionId(listboxId, index)}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={selected}
                  data-slot="searchable-combobox-option"
                  data-active={String(activeIndex === index)}
                  className={cn(
                    "flex w-full cursor-pointer items-center justify-between gap-2 rounded-xs bg-transparent px-2.5 py-1.5 text-left text-sm text-(--text-primary) transition-colors duration-(--duration-fast) ease-(--ease-out) hover:bg-(--surface-raised)",
                    activeIndex === index && "bg-(--surface-raised)",
                  )}
                  onMouseMove={() => setActiveIndex(index)}
                  onClick={() => choose(option.value)}
                >
                  <span className="min-w-0 truncate">{highlightLabel(option.label, query)}</span>
                  {selected ? (
                    <Check className="size-3.5 shrink-0 text-(--tone-accent-fg)" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })
          )}
        </div>
      ) : null}
    </div>
  );
}
