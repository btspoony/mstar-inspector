import { Fragment, useEffect, useRef, type ReactNode } from "react";
import { Button } from "@design-system";
import { t } from "../../i18n";
import { readBoot } from "../boot";
import { ErrorState, errorStateMessage } from "./state/ErrorState";

export type LongListPageInfo =
  | { mode: "load-more"; loaded: number }
  | { mode: "paged"; from: number; to: number; total: number; pageCount: number };

type CommonProps<T> = {
  items: readonly T[];
  getItemKey: (item: T) => string;
  renderItem: (item: T) => ReactNode;
  loading: boolean;
  /** Disables paged prev/next navigation without marking the list busy or loading. */
  navigationDisabled?: boolean;
  /** A caught read failure (classified by ErrorState) or an explicit message. */
  error: unknown;
  onRetry: () => void;
  emptyState: ReactNode;
  ariaLabel: string;
};

export type LongListPaginationProps<T> = CommonProps<T> & (
  | { mode: "load-more"; hasMore: boolean; loadingMore: boolean; onLoadMore: () => void }
  | {
      mode: "paged";
      page: number;
      pageSize: number;
      total: number;
      /** Rows actually loaded for this page when `items` wraps semantic markup rather than one item per row. */
      loadedCount?: number;
      onPageChange: (page: number) => void;
    }
);

type FocusTrigger = "load-more" | "prev" | "next" | "retry";

/**
 * Shared presentational long-list shell. The caller owns request state and
 * pagination data; this component renders rows, the six list states and one
 * native control cluster below the list.
 */
export function LongListPagination<T>(props: LongListPaginationProps<T>) {
  const {
    items,
    getItemKey,
    renderItem,
    loading,
    navigationDisabled = false,
    error,
    onRetry,
    emptyState,
    ariaLabel,
  } = props;
  const locale = readBoot().locale;
  const hasItems = items.length > 0;

  const loadingMore = props.mode === "load-more" && props.loadingMore;

  let hasMore = false;
  let pageCount = 1;
  let requestedPage = 1;
  let currentPage = 1;
  let pageSize = 1;
  let from = 0;
  let to = 0;
  let total = 0;
  let overrange = false;
  if (props.mode === "load-more") {
    hasMore = props.hasMore;
  } else {
    pageSize = Number.isFinite(props.pageSize) ? Math.max(1, Math.floor(props.pageSize)) : 1;
    total = Number.isFinite(props.total) ? Math.max(0, Math.trunc(props.total)) : 0;
    pageCount = Math.max(1, Math.ceil(total / pageSize));
    const rawPage = Number.isFinite(props.page) ? Math.trunc(props.page) : 1;
    requestedPage = Math.max(1, rawPage);
    overrange = requestedPage > pageCount;
    currentPage = Math.min(requestedPage, pageCount);
    const countSource = props.loadedCount !== undefined ? props.loadedCount : items.length;
    const loadedCount = Number.isFinite(countSource) ? Math.max(0, Math.trunc(countSource)) : 0;
    const windowStart = (currentPage - 1) * pageSize;
    if (total > 0 && !overrange) {
      const visible = Math.min(pageSize, loadedCount);
      if (visible > 0) {
        from = Math.min(total, windowStart + 1);
        to = Math.min(total, windowStart + visible);
      }
    }
  }

  const info: LongListPageInfo =
    props.mode === "load-more"
      ? { mode: "load-more", loaded: items.length }
      : { mode: "paged", from, to, total, pageCount };

  const errorText =
    error === null || error === undefined
      ? null
      : typeof error === "string"
        ? errorStateMessage(locale, error.trim() === "" ? undefined : error)
        : errorStateMessage(locale, undefined, error);
  const errorMessage = errorText !== null && !loading && !loadingMore ? errorText : null;

  const recovering = overrange && !loading && !loadingMore && errorMessage === null;
  const busy = loading || loadingMore || recovering;

  const state =
    (loading || recovering) && !hasItems
      ? "initial-loading"
      : loadingMore
        ? "loading-more"
        : loading || recovering
          ? info.mode === "paged"
            ? "page-loading"
            : "loading-more"
          : errorMessage !== null
            ? "error"
            : !hasItems
              ? "empty"
              : info.mode === "load-more" && !hasMore
                ? "end"
                : "ready";

  let statusText = "";
  if (loading || recovering) statusText = t(locale, "common.loading");
  else if (loadingMore) statusText = t(locale, "common.longList.loadingMore");
  else if (errorMessage !== null) statusText = errorMessage;
  else if (info.mode === "load-more") {
    if (info.loaded > 0) {
      statusText = hasMore
        ? t(locale, "common.longList.loadedCount", { count: info.loaded })
        : t(locale, "common.longList.noMore");
    }
  } else if (hasItems && info.total > 0) {
    statusText = t(locale, "common.longList.range", {
      from: info.from,
      to: info.to,
      total: info.total,
    });
  }

  const rootRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<FocusTrigger | null>(null);
  const focusedError = useRef(false);
  const recoveryKey = useRef<string | null>(null);
  const pagedOnPageChange = props.mode === "paged" ? props.onPageChange : null;

  useEffect(() => {
    if (pagedOnPageChange === null) {
      recoveryKey.current = null;
      return;
    }
    if (loading || loadingMore || errorMessage !== null) return;
    if (!overrange) {
      recoveryKey.current = null;
      return;
    }
    const key = `${requestedPage}:${pageCount}:${pageSize}:${total}`;
    if (recoveryKey.current === key) return;
    recoveryKey.current = key;
    pagedOnPageChange(pageCount);
  }, [
    pagedOnPageChange,
    loading,
    loadingMore,
    errorMessage,
    overrange,
    requestedPage,
    pageCount,
    pageSize,
    total,
  ]);

  useEffect(() => {
    if (errorMessage === null) focusedError.current = false;
    if (busy) return;
    if (errorMessage !== null) {
      if (pendingFocus.current !== null && !focusedError.current) {
        focusedError.current = true;
        rootRef.current?.querySelector<HTMLElement>('[data-slot="long-list-error"] button')?.focus();
      }
      return;
    }
    const trigger = pendingFocus.current;
    if (trigger === null) return;
    pendingFocus.current = null;
    if (navigationDisabled) return;
    const root = rootRef.current;
    if (root === null) return;
    let target: HTMLElement | null | undefined;
    if (trigger === "retry") {
      if (info.mode === "load-more") {
        const button = root.querySelector<HTMLButtonElement>('[data-slot="long-list-nav"] button');
        target =
          button !== null && !button.disabled
            ? button
            : root.querySelector<HTMLElement>('[data-slot="long-list-status"]');
      } else {
        const navButtons = [
          ...root.querySelectorAll<HTMLButtonElement>('[data-slot="long-list-nav"] button'),
        ];
        target =
          navButtons.find((button) => !button.disabled) ??
          root.querySelector<HTMLElement>('[data-slot="long-list-status"]');
      }
    } else if (trigger === "load-more") {
      const button = root.querySelector<HTMLButtonElement>('[data-slot="long-list-nav"] button');
      target =
        button !== null && !button.disabled
          ? button
          : root.querySelector<HTMLElement>('[data-slot="long-list-status"]');
    } else {
      const navButtons = root.querySelectorAll<HTMLButtonElement>('[data-slot="long-list-nav"] button');
      const primary = trigger === "prev" ? navButtons[0] : navButtons[1];
      const fallback = trigger === "prev" ? navButtons[1] : navButtons[0];
      target =
        primary !== undefined && !primary.disabled
          ? primary
          : fallback !== undefined && !fallback.disabled
            ? fallback
            : root.querySelector<HTMLElement>('[data-slot="long-list-status"]');
    }
    target?.focus();
  }, [busy, navigationDisabled, errorMessage, items.length, info.mode, hasMore, currentPage, pageCount]);

  const handleLoadMore = () => {
    if (props.mode !== "load-more") return;
    pendingFocus.current = "load-more";
    props.onLoadMore();
  };

  const handleRetry = () => {
    pendingFocus.current = "retry";
    onRetry();
  };

  const handlePage = (direction: -1 | 1) => {
    if (props.mode !== "paged") return;
    pendingFocus.current = direction < 0 ? "prev" : "next";
    const next = Math.min(Math.max(requestedPage + direction, 1), pageCount);
    if (next === currentPage) {
      pendingFocus.current = null;
      return;
    }
    props.onPageChange(next);
  };

  const pending = busy || errorMessage !== null || navigationDisabled;

  return (
    <div
      ref={rootRef}
      data-slot="long-list-pagination"
      data-mode={info.mode}
      data-state={state}
      aria-busy={busy}
      className="flex flex-col gap-(--spacing-4)"
    >
      {hasItems ? (
        <div data-slot="long-list-items" className="flex flex-col">
          {items.map((item) => (
            <Fragment key={getItemKey(item)}>{renderItem(item)}</Fragment>
          ))}
        </div>
      ) : null}
      {state === "empty" ? <div data-slot="long-list-empty">{emptyState}</div> : null}
      {errorMessage !== null ? (
        <div data-slot="long-list-error">
          <ErrorState
            locale={locale}
            {...(typeof error === "string" ? { message: errorMessage } : { error })}
            onRetry={handleRetry}
          />
        </div>
      ) : null}
      <div data-slot="long-list-footer" className="flex flex-wrap items-center gap-(--spacing-3)">
        <p
          data-slot="long-list-status"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          tabIndex={-1}
          className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) tabular-nums text-(--text-faint)"
        >
          {statusText}
        </p>
        {info.mode === "load-more" && hasItems && hasMore && errorMessage === null ? (
          <nav
            data-slot="long-list-nav"
            aria-label={ariaLabel}
            aria-busy={busy}
            className="flex items-center gap-(--spacing-3)"
          >
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={handleLoadMore}
            >
              {t(locale, "common.longList.loadMore")}
            </Button>
          </nav>
        ) : null}
        {props.mode === "paged" && hasItems ? (
          <nav
            data-slot="long-list-nav"
            aria-label={ariaLabel}
            aria-busy={busy}
            className="flex items-center gap-(--spacing-3)"
          >
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pending || currentPage <= 1}
              onClick={() => handlePage(-1)}
            >
              {t(locale, "common.longList.previous")}
            </Button>
            <span data-slot="long-list-page" className="text-sm tabular-nums text-muted-foreground">
              {t(locale, "common.longList.page", { page: currentPage, pageCount })}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pending || currentPage >= pageCount}
              onClick={() => handlePage(1)}
            >
              {t(locale, "common.longList.next")}
            </Button>
          </nav>
        ) : null}
      </div>
    </div>
  );
}
