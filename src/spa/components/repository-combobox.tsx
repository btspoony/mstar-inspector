import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { t, type Locale } from "../../i18n";
import { ADD_REPOSITORY_LIMIT, type InstallationRepository } from "../pages/data";
import { StatusBadge, cn } from "@design-system";

/**
 * Maximum number of matching repository rows mounted inside the floating
 * combobox popover. An App installed on "All repositories" can grant hundreds;
 * capping at 10 keeps the popover compact and fixed-height without a virtualizer.
 */
export const REPOSITORY_LIST_CAP = 10;

/**
 * Case-insensitive substring filter over `owner/name`. An empty/whitespace
 * query preserves the full payload list in server order so focus-to-open shows
 * the first {@link REPOSITORY_LIST_CAP} repositories immediately.
 */
function filterRepositories(
  repositories: readonly InstallationRepository[],
  query: string,
): InstallationRepository[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...repositories];
  return repositories.filter((repo) =>
    `${repo.owner}/${repo.name}`.toLowerCase().includes(needle),
  );
}

function optionId(listboxId: string, repoId: number): string {
  return `${listboxId}-option-${repoId}`;
}

function isRowDisabled(
  repo: InstallationRepository,
  existingRepoIds: ReadonlySet<number>,
  selectedRepoIds: ReadonlySet<number>,
  limit: number,
): boolean {
  // `claimed` is the wire flag for an already-added repository: a live target
  // of THIS workspace, so the dialog never offers it again.
  if (existingRepoIds.has(repo.repo_id) || repo.claimed) return true;
  // At the batch limit only selected rows stay tappable (to deselect); an
  // unselected row would make the submit the server must refuse.
  return selectedRepoIds.size >= limit && !selectedRepoIds.has(repo.repo_id);
}

function stepEnabledIndex(
  visible: readonly InstallationRepository[],
  existingRepoIds: ReadonlySet<number>,
  selectedRepoIds: ReadonlySet<number>,
  current: number,
  step: 1 | -1,
): number {
  const start =
    current < 0 || current >= visible.length
      ? step === 1
        ? -1
        : visible.length
      : current;
  for (let index = start + step; index >= 0 && index < visible.length; index += step) {
    if (!isRowDisabled(visible[index]!, existingRepoIds, selectedRepoIds, ADD_REPOSITORY_LIMIT)) {
      return index;
    }
  }
  if (
    current >= 0 &&
    current < visible.length &&
    !isRowDisabled(visible[current]!, existingRepoIds, selectedRepoIds, ADD_REPOSITORY_LIMIT)
  ) {
    return current;
  }
  return -1;
}

function renderHighlightedSegment(
  segment: string,
  segmentStart: number,
  matchStart: number,
  matchEnd: number,
): ReactNode {
  const segmentEnd = segmentStart + segment.length;
  const overlapStart = Math.max(segmentStart, matchStart);
  const overlapEnd = Math.min(segmentEnd, matchEnd);
  if (overlapStart >= overlapEnd) return segment;
  const before = segment.slice(0, overlapStart - segmentStart);
  const hit = segment.slice(overlapStart - segmentStart, overlapEnd - segmentStart);
  const after = segment.slice(overlapEnd - segmentStart);
  return (
    <>
      {before}
      <mark className="rounded-xs bg-(--tone-accent-bg) px-0.5 text-(--tone-accent-fg)">{hit}</mark>
      {after}
    </>
  );
}

function RepositoryLabel({
  owner,
  name,
  needle,
}: {
  owner: string;
  name: string;
  needle: string;
}) {
  const ownerPrefix = `${owner}/`;
  const fullName = `${ownerPrefix}${name}`;
  const trimmed = needle.trim();
  const matchStart = trimmed === "" ? -1 : fullName.toLowerCase().indexOf(trimmed.toLowerCase());
  const matchEnd = matchStart === -1 ? -1 : matchStart + trimmed.length;
  return (
    <span className="min-w-0 truncate">
      <span className="text-(--text-muted)">
        {matchStart === -1
          ? ownerPrefix
          : renderHighlightedSegment(ownerPrefix, 0, matchStart, matchEnd)}
      </span>
      <span className="font-medium text-(--text-primary)">
        {matchStart === -1
          ? name
          : renderHighlightedSegment(name, ownerPrefix.length, matchStart, matchEnd)}
      </span>
    </span>
  );
}

/**
 * Pure open-popover face (no state or effects) so static SSR and unit tests
 * can inspect header counts, 10-row capping, match highlighting, and disabled
 * pills directly. The stateful {@link RepositoryCombobox} mounts this inside
 * its floating absolute popover while open.
 */
function RepositoryComboboxPanel({
  locale,
  repositories,
  query,
  matches: providedMatches,
  existingRepoIds,
  selectedRepoIds,
  listboxId,
  activeIndex,
  busy = false,
  onToggleRepo,
  onHoverIndex,
}: {
  locale: Locale;
  repositories: readonly InstallationRepository[];
  query: string;
  matches?: readonly InstallationRepository[];
  existingRepoIds: ReadonlySet<number>;
  selectedRepoIds: ReadonlySet<number>;
  listboxId: string;
  activeIndex: number;
  busy?: boolean;
  onToggleRepo?: (repoId: number) => void;
  onHoverIndex?: (index: number) => void;
}) {
  const needle = query.trim();
  const matches = providedMatches ?? filterRepositories(repositories, query);
  const visible = matches.slice(0, REPOSITORY_LIST_CAP);
  const truncated = matches.length > REPOSITORY_LIST_CAP;

  const headerLead =
    matches.length === 0
      ? t(locale, "targets.addDialog.resultsCount", { count: 0 })
      : truncated
        ? needle === ""
          ? t(locale, "targets.addDialog.availableCountTruncated", {
              count: matches.length,
              cap: REPOSITORY_LIST_CAP,
            })
          : t(locale, "targets.addDialog.resultsTruncated", {
              count: matches.length,
              cap: REPOSITORY_LIST_CAP,
            })
        : needle === ""
          ? t(locale, "targets.addDialog.availableCount", { count: matches.length })
          : t(locale, "targets.addDialog.resultsCount", { count: matches.length });

  const headerHint =
    matches.length === 0
      ? null
      : truncated
        ? t(locale, "targets.addDialog.dropdownNarrowHint")
        : t(locale, "targets.addDialog.dropdownHint");

  return (
    <div
      id={listboxId}
      role="listbox"
      aria-multiselectable="true"
      data-slot="repo-combobox-popover"
      className="absolute inset-x-0 top-full z-50 mt-1.5 overflow-hidden rounded-lg border border-(--border-strong) bg-(--surface-raised) shadow-(--shadow-pop)"
      onMouseDown={(event) => event.preventDefault()}
    >
      <div
        role="presentation"
        className="flex items-center justify-between gap-2 border-b border-(--border-subtle) bg-(--surface-card) px-3 py-2 text-xs text-(--text-muted)"
      >
        <span className="tabular-nums">{headerLead}</span>
        {headerHint ? <span className="text-(--text-faint)">{headerHint}</span> : null}
      </div>
      {matches.length === 0 ? (
        <div className="px-4 py-6 text-center text-xs text-(--text-muted)">
          {t(locale, "targets.addDialog.noMatch", { query: needle })}
        </div>
      ) : (
        <div className="max-h-76 overflow-y-auto py-1">
          {visible.map((repo, idx) => {
            const added = existingRepoIds.has(repo.repo_id) || repo.claimed;
            const rowDisabled = isRowDisabled(repo, existingRepoIds, selectedRepoIds, ADD_REPOSITORY_LIMIT);
            const checked = added || selectedRepoIds.has(repo.repo_id);
            const isActive = idx === activeIndex && !rowDisabled;
            const rowId = optionId(listboxId, repo.repo_id);
            return (
              <button
                key={repo.repo_id}
                id={rowId}
                type="button"
                role="option"
                aria-selected={checked}
                data-slot="repo-combobox-option"
                data-repo-id={String(repo.repo_id)}
                data-active={isActive ? "true" : "false"}
                disabled={rowDisabled || busy}
                className={cn(
                  "flex w-full items-center justify-between gap-2 bg-transparent px-3 py-2 text-left text-sm text-(--text-primary) transition-colors duration-(--duration-fast) ease-(--ease-out)",
                  !rowDisabled && !busy && "cursor-pointer hover:bg-(--surface-raised)",
                  isActive && "bg-(--surface-raised)",
                  (rowDisabled || busy) && "cursor-not-allowed opacity-55",
                )}
                onMouseMove={() => {
                  if (!rowDisabled && !busy) onHoverIndex?.(idx);
                }}
                onClick={() => {
                  if (!rowDisabled && !busy) onToggleRepo?.(repo.repo_id);
                }}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden="true"
                    data-checked={String(!added && checked)}
                    data-locked={String(added)}
                    className={cn(
                      "inline-flex size-4 shrink-0 items-center justify-center rounded-xs",
                      added
                        ? "border border-(--border-default) bg-(--surface-inset) text-(--text-muted)"
                        : checked
                          ? "border border-(--tone-accent-solid) bg-(--tone-accent-solid) text-(--on-brand)"
                          : "border border-(--border-strong) bg-(--surface-page)",
                    )}
                  >
                    {checked ? <Check className="size-3" strokeWidth={3} /> : null}
                  </span>
                  <RepositoryLabel owner={repo.owner} name={repo.name} needle={needle} />
                </span>
                {added ? (
                  <StatusBadge tone="neutral">{t(locale, "targets.addDialog.alreadyAdded")}</StatusBadge>
                ) : null}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Floating multi-select repository search combobox with a fixed 10-row popover
 * and a removable selected-chip tray below the input. Opening or typing never
 * changes the dialog's layout height.
 */
export function RepositoryCombobox({
  locale,
  repositories,
  existingRepoIds,
  selectedRepoIds,
  disabled = false,
  busy = false,
  onToggleRepo,
  inputId = "add-repository-search",
  ariaLabel,
}: {
  locale: Locale;
  repositories: readonly InstallationRepository[];
  existingRepoIds: ReadonlySet<number>;
  selectedRepoIds: ReadonlySet<number>;
  disabled?: boolean;
  busy?: boolean;
  onToggleRepo?: (repoId: number) => void;
  inputId?: string;
  ariaLabel?: string;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();

  const isOpen = !disabled && open;
  const matches = useMemo(
    () => filterRepositories(repositories, query),
    [repositories, query],
  );
  const visible = matches.slice(0, REPOSITORY_LIST_CAP);
  const rawActiveRepo = activeIndex >= 0 ? visible[activeIndex] : undefined;
  const activeRepo =
    rawActiveRepo !== undefined &&
    !isRowDisabled(rawActiveRepo, existingRepoIds, selectedRepoIds, ADD_REPOSITORY_LIMIT)
      ? rawActiveRepo
      : undefined;

  useEffect(() => {
    if (disabled) {
      setOpen(false);
      setActiveIndex(-1);
    }
  }, [disabled]);

  useEffect(() => {
    if (!isOpen) return;
    function onPointerDown(event: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
        setActiveIndex(-1);
      }
    }
    function onFocusIn(event: FocusEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
        setActiveIndex(-1);
      }
    }
    function onCaptureKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      setOpen(false);
      setActiveIndex(-1);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("keydown", onCaptureKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("keydown", onCaptureKeyDown, true);
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !activeRepo) return;
    document.getElementById(optionId(listboxId, activeRepo.repo_id))?.scrollIntoView({ block: "nearest" });
  }, [isOpen, activeRepo, listboxId]);

  const chosen = repositories.filter((repo) => selectedRepoIds.has(repo.repo_id));

  return (
    <div className="flex flex-col gap-2">
      <div ref={rootRef} className="relative" data-slot="repo-combobox">
        <div
          data-slot="repo-combobox-trigger"
          data-disabled={String(disabled)}
          className={cn(
            "flex h-(--field-height) items-center gap-2 rounded-sm border border-(--field-border) bg-(--field-bg) px-3 transition-colors duration-(--duration-fast) ease-(--ease-out)",
            disabled
              ? "cursor-not-allowed bg-(--surface-inset)"
              : "focus-within:border-(--focus-ring) focus-within:ring-2 focus-within:ring-(--focus-ring)",
          )}
        >
          <Search className="size-4 shrink-0 text-(--text-faint)" aria-hidden="true" />
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            autoComplete="off"
            role="combobox"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-expanded={isOpen}
            aria-controls={isOpen ? listboxId : undefined}
            aria-activedescendant={
              isOpen && activeRepo ? optionId(listboxId, activeRepo.repo_id) : undefined
            }
            aria-label={ariaLabel ?? t(locale, "targets.addDialog.searchLabel")}
            disabled={disabled}
            placeholder={t(locale, "targets.addDialog.searchHint")}
            value={query}
            className="min-w-0 flex-1 border-0 bg-transparent text-sm text-(--field-fg) outline-none placeholder:text-(--field-placeholder) disabled:cursor-not-allowed"
            onFocus={() => {
              if (!disabled) setOpen(true);
            }}
            onClick={() => {
              if (!disabled) setOpen(true);
            }}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(-1);
              setOpen(true);
            }}
            onKeyDown={(event) => {
              if (disabled) return;
              if (!isOpen) {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  setOpen(true);
                  setActiveIndex(
                    stepEnabledIndex(
                      visible,
                      existingRepoIds,
                      selectedRepoIds,
                      -1,
                      event.key === "ArrowDown" ? 1 : -1,
                    ),
                  );
                }
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                event.nativeEvent.stopPropagation();
                setOpen(false);
                setActiveIndex(-1);
              } else if (event.key === "ArrowDown") {
                event.preventDefault();
                setActiveIndex((index) => stepEnabledIndex(visible, existingRepoIds, selectedRepoIds, index, 1));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveIndex((index) => stepEnabledIndex(visible, existingRepoIds, selectedRepoIds, index, -1));
              } else if (event.key === "Enter" && activeRepo !== undefined) {
                event.preventDefault();
                if (!busy) {
                  onToggleRepo?.(activeRepo.repo_id);
                }
              }
            }}
          />
          {!disabled && query.length > 0 ? (
            <button
              type="button"
              aria-label={t(locale, "targets.addDialog.clearSearch")}
              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm bg-(--surface-inset) text-(--text-muted) hover:text-(--text-primary)"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setQuery("");
                setActiveIndex(-1);
                setOpen(true);
                inputRef.current?.focus();
              }}
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            disabled={disabled}
            aria-label={t(locale, "targets.addDialog.toggleList")}
            className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm bg-transparent text-(--text-muted) hover:text-(--text-primary) disabled:cursor-not-allowed"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              if (disabled) return;
              const next = !open;
              setOpen(next);
              if (next) inputRef.current?.focus();
              else setActiveIndex(-1);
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
          <RepositoryComboboxPanel
            locale={locale}
            repositories={repositories}
            query={query}
            matches={matches}
            existingRepoIds={existingRepoIds}
            selectedRepoIds={selectedRepoIds}
            listboxId={listboxId}
            activeIndex={activeIndex}
            busy={busy}
            onToggleRepo={onToggleRepo}
            onHoverIndex={setActiveIndex}
          />
        ) : null}
      </div>

      <div
        data-slot="repo-selected-tray"
        className="flex min-h-8.5 flex-wrap items-center gap-1"
      >
        {disabled ? (
          <span className="text-xs text-(--text-faint)">
            {t(locale, "targets.addDialog.waitingForAppHint")}
          </span>
        ) : chosen.length === 0 ? (
          <span className="text-xs text-(--text-faint)">
            {t(locale, "targets.addDialog.emptyTrayHint", { cap: REPOSITORY_LIST_CAP })}
          </span>
        ) : (
          chosen.map((repo) => (
            <span
              key={repo.repo_id}
              data-slot="repo-selected-chip"
              data-repo-id={String(repo.repo_id)}
              className="inline-flex items-center gap-1 rounded-sm border border-(--tone-accent-border) bg-(--tone-accent-bg) py-1 pr-1 pl-2 text-xs font-medium text-(--tone-accent-fg)"
            >
              <span>{`${repo.owner}/${repo.name}`}</span>
              <button
                type="button"
                disabled={busy}
                aria-label={t(locale, "targets.addDialog.removeSelected", { name: repo.name })}
                className="inline-flex size-4 cursor-pointer items-center justify-center rounded-sm text-current hover:opacity-75 disabled:cursor-not-allowed disabled:opacity-50"
                onClick={() => onToggleRepo?.(repo.repo_id)}
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </span>
          ))
        )}
      </div>
    </div>
  );
}
