import { describe, expect, mock, test } from "bun:test";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Locale } from "../../src/i18n";
import {
  LongListPagination,
  type LongListPaginationProps,
} from "../../src/spa/components/LongListPagination";
import { installDom } from "./dom";

type Row = { id: string; label: string };

const ROWS: readonly Row[] = [
  { id: "a", label: "Alpha" },
  { id: "b", label: "Beta" },
  { id: "c", label: "Gamma" },
];

type LoadMoreProps = Extract<LongListPaginationProps<Row>, { mode: "load-more" }>;
type PagedProps = Extract<LongListPaginationProps<Row>, { mode: "paged" }>;

const base = (items: readonly Row[] = ROWS) => ({
  items,
  getItemKey: (item: Row) => item.id,
  renderItem: (item: Row) => createElement("div", { "data-row": item.id }, item.label),
  ariaLabel: "Ledger rows",
});

const loadMoreProps = (overrides: Partial<LoadMoreProps> = {}): LoadMoreProps => ({
  ...base(overrides.items ?? ROWS),
  mode: "load-more",
  loading: false,
  error: null,
  onRetry: () => {},
  emptyState: null,
  hasMore: true,
  loadingMore: false,
  onLoadMore: () => {},
  ...overrides,
});

const pagedProps = (overrides: Partial<PagedProps> = {}): PagedProps => ({
  ...base(overrides.items ?? ROWS),
  mode: "paged",
  loading: false,
  error: null,
  onRetry: () => {},
  emptyState: null,
  page: 1,
  pageSize: 3,
  total: 3,
  onPageChange: () => {},
  ...overrides,
});

type Props = LongListPaginationProps<Row>;

async function mount(props: Props, locale: Locale = "en") {
  const { win, cleanup: cleanupDom } = installDom("http://localhost/dashboard");
  (win as unknown as { __BOOT__?: { locale: Locale } }).__BOOT__ = { locale };
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => root.render(createElement(LongListPagination<Row>, props)));
  return {
    win,
    container: container as unknown as HTMLElement,
    rerender: async (next: Props) => {
      await act(async () => root.render(createElement(LongListPagination<Row>, next)));
    },
    click: async (target: Element | null) => {
      expect(target).not.toBeNull();
      await act(async () => {
        (target as HTMLElement).dispatchEvent(
          new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event,
        );
      });
    },
    cleanup: async () => {
      await act(async () => root.unmount());
      cleanupDom();
    },
  };
}

const buttons = (container: Element): HTMLButtonElement[] =>
  [...container.querySelectorAll("button")] as HTMLButtonElement[];

const buttonNamed = (container: Element, label: string): HTMLButtonElement | null =>
  buttons(container).find((button) => button.textContent?.trim() === label) ?? null;

const status = (container: Element): HTMLElement | null =>
  container.querySelector('[role="status"]') as HTMLElement | null;

const rootSlot = (container: Element): HTMLElement =>
  container.querySelector('[data-slot="long-list-pagination"]') as HTMLElement;

const rowIds = (container: Element): string[] =>
  [...container.querySelectorAll("[data-row]")].map((node) => node.getAttribute("data-row") ?? "");

type AppendReply = { rows: readonly Row[]; nextCursor: string | null };

function LoadMoreCaller({ request }: { request: (cursor: string) => Promise<AppendReply> }) {
  const [rows, setRows] = useState<readonly Row[]>(ROWS.slice(0, 2));
  const [cursor, setCursor] = useState("cursor-1");
  const [hasMore, setHasMore] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () => {
    setError(null);
    setLoadingMore(true);
    const at = cursor;
    request(at).then(
      (reply) => {
        setRows((previous) => {
          const seen = new Set(previous.map((row) => row.id));
          return [...previous, ...reply.rows.filter((row) => !seen.has(row.id))];
        });
        setCursor(reply.nextCursor ?? "");
        setHasMore(reply.nextCursor !== null);
        setLoadingMore(false);
      },
      () => {
        setLoadingMore(false);
        setError("Load failed");
      },
    );
  };
  const props: LoadMoreProps = {
    mode: "load-more",
    items: rows,
    getItemKey: (row) => row.id,
    renderItem: (row) => createElement("div", { "data-row": row.id }, row.label),
    loading: false,
    error,
    onRetry: load,
    emptyState: null,
    ariaLabel: "Ledger rows",
    hasMore,
    loadingMore,
    onLoadMore: load,
  };
  return createElement(LongListPagination<Row>, props);
}

describe("LongListPagination load-more mode", () => {
  test("ready renders rows, a native Load more button, nav label and polite status", async () => {
    const view = await mount(loadMoreProps());
    try {
      expect(rowIds(view.container)).toEqual(["a", "b", "c"]);
      expect(view.container.textContent).toContain("Alpha");
      const button = buttonNamed(view.container, "Load more");
      expect(button).not.toBeNull();
      expect(button!.tagName).toBe("BUTTON");
      expect(button!.type).toBe("button");
      expect(button!.disabled).toBe(false);
      const nav = view.container.querySelector("nav");
      expect(nav?.getAttribute("aria-label")).toBe("Ledger rows");
      expect(nav?.getAttribute("aria-busy")).toBe("false");
      expect(status(view.container)?.getAttribute("aria-live")).toBe("polite");
      expect(status(view.container)?.textContent).toBe("3 loaded");
      expect(rootSlot(view.container).getAttribute("data-state")).toBe("ready");
      expect(rootSlot(view.container).getAttribute("aria-busy")).toBe("false");
      button!.focus();
      expect(view.win.document.activeElement as unknown).toBe(button);
    } finally {
      await view.cleanup();
    }
  });

  test("initial loading shows loading, not empty state or controls, and sets aria-busy", async () => {
    const view = await mount(
      loadMoreProps({
        items: [],
        loading: true,
        hasMore: false,
        emptyState: createElement("p", null, "Nothing here"),
      }),
    );
    try {
      expect(view.container.textContent).toContain("Loading…");
      expect(view.container.textContent).not.toContain("Nothing here");
      expect(buttons(view.container)).toHaveLength(0);
      expect(status(view.container)?.textContent).toBe("Loading…");
      expect(rootSlot(view.container).getAttribute("data-state")).toBe("initial-loading");
      expect(rootSlot(view.container).getAttribute("aria-busy")).toBe("true");
    } finally {
      await view.cleanup();
    }
  });

  test("loading-more preserves rows, disables only the append action and announces", async () => {
    const view = await mount(loadMoreProps({ loadingMore: true }));
    try {
      expect(rowIds(view.container)).toEqual(["a", "b", "c"]);
      const button = buttonNamed(view.container, "Load more");
      expect(button).not.toBeNull();
      expect(button!.disabled).toBe(true);
      expect(view.container.querySelector("nav")?.getAttribute("aria-busy")).toBe("true");
      expect(rootSlot(view.container).getAttribute("data-state")).toBe("loading-more");
      expect(rootSlot(view.container).getAttribute("aria-busy")).toBe("true");
      expect(status(view.container)?.textContent).toBe("Loading more…");
    } finally {
      await view.cleanup();
    }
  });

  test("append keeps loaded rows and returns focus to the Load more control", async () => {
    const onLoadMore = mock(() => {});
    const firstPage = loadMoreProps({ items: ROWS.slice(0, 2), onLoadMore });
    const view = await mount(firstPage);
    try {
      const button = buttonNamed(view.container, "Load more")!;
      button.focus();
      await view.click(button);
      expect(onLoadMore).toHaveBeenCalledTimes(1);

      await view.rerender(loadMoreProps({ items: ROWS.slice(0, 2), loadingMore: true, onLoadMore }));
      expect(buttonNamed(view.container, "Load more")!.disabled).toBe(true);
      expect(rowIds(view.container)).toEqual(["a", "b"]);
      button.blur();

      await view.rerender(loadMoreProps({ items: ROWS, loadingMore: false, onLoadMore }));
      expect(rowIds(view.container)).toEqual(["a", "b", "c"]);
      expect(view.container.textContent).toContain("Gamma");
      expect(view.win.document.activeElement as unknown).toBe(
        buttonNamed(view.container, "Load more"),
      );
    } finally {
      await view.cleanup();
    }
  });

  test("error preserves loaded rows, announces the error and retries through onRetry", async () => {
    const onRetry = mock(() => {});
    const view = await mount(
      loadMoreProps({
        items: ROWS.slice(0, 2),
        error: "Could not load more",
        onRetry,
      }),
    );
    try {
      expect(rowIds(view.container)).toEqual(["a", "b"]);
      expect(view.container.textContent).toContain("Could not load more");
      expect(status(view.container)?.textContent).toBe("Could not load more");
      expect(rootSlot(view.container).getAttribute("data-state")).toBe("error");
      expect(rootSlot(view.container).getAttribute("aria-busy")).toBe("false");
      expect(buttonNamed(view.container, "Load more")).toBeNull();
      const retry = buttonNamed(view.container, "Retry");
      expect(retry).not.toBeNull();
      await view.click(retry);
      expect(onRetry).toHaveBeenCalledTimes(1);
    } finally {
      await view.cleanup();
    }
  });

  test("initial error shows Retry instead of the empty state", async () => {
    const view = await mount(
      loadMoreProps({
        items: [],
        error: "Initial read failed",
        emptyState: createElement("p", null, "Nothing here"),
      }),
    );
    try {
      expect(view.container.textContent).toContain("Initial read failed");
      expect(view.container.textContent).not.toContain("Nothing here");
      expect(buttonNamed(view.container, "Retry")).not.toBeNull();
      expect(buttonNamed(view.container, "Load more")).toBeNull();
    } finally {
      await view.cleanup();
    }
  });

  test("end state shows No more items and no Load more button", async () => {
    const view = await mount(loadMoreProps({ hasMore: false }));
    try {
      expect(rowIds(view.container)).toEqual(["a", "b", "c"]);
      expect(buttonNamed(view.container, "Load more")).toBeNull();
      expect(status(view.container)?.textContent).toBe("No more items");
      expect(rootSlot(view.container).getAttribute("data-state")).toBe("end");
    } finally {
      await view.cleanup();
    }
  });

  test("empty state renders only after a successful empty load", async () => {
    const view = await mount(
      loadMoreProps({
        items: [],
        hasMore: false,
        emptyState: createElement("p", null, "No ledger records"),
      }),
    );
    try {
      expect(view.container.textContent).toContain("No ledger records");
      expect(buttons(view.container)).toHaveLength(0);
      expect(status(view.container)?.textContent).toBe("");
      expect(rootSlot(view.container).getAttribute("data-state")).toBe("empty");
    } finally {
      await view.cleanup();
    }
  });
});

describe("LongListPagination paged mode", () => {
  test("ready shows page, range and native controls with clamped neighbors", async () => {
    const onPageChange = mock((_page: number) => {});
    const view = await mount(
      pagedProps({
        items: ROWS.slice(0, 2),
        page: 2,
        pageSize: 10,
        total: 25,
        onPageChange,
      }),
    );
    try {
      expect(rowIds(view.container)).toEqual(["a", "b"]);
      expect(view.container.querySelector('[data-slot="long-list-page"]')?.textContent).toBe(
        "Page 2 of 3",
      );
      expect(status(view.container)?.getAttribute("aria-live")).toBe("polite");
      expect(status(view.container)?.textContent).toBe("11–12 / 25");
      const nav = view.container.querySelectorAll("nav");
      expect(nav).toHaveLength(1);
      expect(nav[0]?.getAttribute("aria-label")).toBe("Ledger rows");
      const previous = buttonNamed(view.container, "Previous")!;
      const next = buttonNamed(view.container, "Next")!;
      for (const control of [previous, next]) {
        expect(control.tagName).toBe("BUTTON");
        expect(control.type).toBe("button");
        expect(control.disabled).toBe(false);
      }
      next.focus();
      expect(view.win.document.activeElement as unknown).toBe(next);
      await view.click(previous);
      await view.click(next);
      expect(onPageChange.mock.calls).toEqual([[1], [3]]);
    } finally {
      await view.cleanup();
    }
  });

  test("clamps out-of-range pages and validates page size", async () => {
    const view = await mount(pagedProps({ page: 0, pageSize: 10, total: 10 }));
    try {
      expect(view.container.querySelector('[data-slot="long-list-page"]')?.textContent).toBe(
        "Page 1 of 1",
      );
      expect(status(view.container)?.textContent).toBe("1–3 / 10");
      expect(buttonNamed(view.container, "Previous")!.disabled).toBe(true);
      expect(buttonNamed(view.container, "Next")!.disabled).toBe(true);

      await view.rerender(pagedProps({ page: 99, pageSize: 10, total: 10 }));
      expect(view.container.querySelector('[data-slot="long-list-page"]')?.textContent).toBe(
        "Page 1 of 1",
      );
      expect(buttonNamed(view.container, "Previous")!.disabled).toBe(true);
      expect(buttonNamed(view.container, "Next")!.disabled).toBe(true);

      await view.rerender(pagedProps({ page: 1, pageSize: 0, total: 3 }));
      expect(view.container.querySelector('[data-slot="long-list-page"]')?.textContent).toBe(
        "Page 1 of 3",
      );
      expect(status(view.container)?.textContent).toBe("1–1 / 3");
      expect(buttonNamed(view.container, "Previous")!.disabled).toBe(true);
      expect(buttonNamed(view.container, "Next")!.disabled).toBe(false);
    } finally {
      await view.cleanup();
    }
  });

  test("recovers an overrange page and clamps emitted pages into 1..pageCount", async () => {
    const onPageChange = mock((_page: number) => {});
    const view = await mount(
      pagedProps({ items: ROWS.slice(0, 2), page: 0, pageSize: 10, total: 25, onPageChange }),
    );
    try {
      await view.click(buttonNamed(view.container, "Next"));
      expect(onPageChange.mock.calls).toEqual([[2]]);
      await view.rerender(
        pagedProps({ items: ROWS.slice(0, 2), page: 99, pageSize: 10, total: 25, onPageChange }),
      );
      expect(view.container.querySelector('[data-slot="long-list-page"]')?.textContent).toBe(
        "Page 3 of 3",
      );
      expect(onPageChange.mock.calls).toEqual([[2], [3]]);
      expect(buttonNamed(view.container, "Previous")!.disabled).toBe(true);
      await view.click(buttonNamed(view.container, "Previous"));
      expect(onPageChange.mock.calls).toEqual([[2], [3]]);
    } finally {
      await view.cleanup();
    }
  });

  test("uses loadedCount for the announced range when items wrap a page", async () => {
    const view = await mount(
      pagedProps({
        items: [ROWS[1]!],
        loadedCount: 2,
        page: 2,
        pageSize: 10,
        total: 25,
      }),
    );
    try {
      expect(view.container.querySelector('[data-slot="long-list-page"]')?.textContent).toBe(
        "Page 2 of 3",
      );
      expect(status(view.container)?.textContent).toBe("11–12 / 25");
    } finally {
      await view.cleanup();
    }
  });

  test("an overrange page asks for the valid last page without announcing a false range", async () => {
    const onPageChange = mock((_page: number) => {});
    const view = await mount(
      pagedProps({
        items: [],
        page: 3,
        pageSize: 10,
        total: 20,
        onPageChange,
        emptyState: createElement("p", null, "Nothing here"),
      }),
    );
    try {
      expect(onPageChange.mock.calls).toEqual([[2]]);
      expect(rootSlot(view.container).getAttribute("data-state")).toBe("initial-loading");
      expect(status(view.container)?.textContent).toBe("Loading…");
      expect(view.container.textContent).not.toContain("11–20");
      expect(view.container.textContent).not.toContain("Nothing here");

      await view.rerender(
        pagedProps({
          items: ROWS.slice(0, 2),
          loadedCount: 2,
          page: 2,
          pageSize: 10,
          total: 20,
          onPageChange,
        }),
      );
      expect(onPageChange.mock.calls).toEqual([[2]]);
      expect(view.container.querySelector('[data-slot="long-list-page"]')?.textContent).toBe(
        "Page 2 of 2",
      );
      expect(status(view.container)?.textContent).toBe("11–12 / 20");
      expect(buttonNamed(view.container, "Next")!.disabled).toBe(true);
    } finally {
      await view.cleanup();
    }
  });

  test("page-loading keeps rows visible, disables navigation and announces loading", async () => {
    const view = await mount(
      pagedProps({
        items: ROWS.slice(0, 2),
        loading: true,
        page: 2,
        pageSize: 10,
        total: 25,
      }),
    );
    try {
      expect(rowIds(view.container)).toEqual(["a", "b"]);
      expect(buttonNamed(view.container, "Previous")!.disabled).toBe(true);
      expect(buttonNamed(view.container, "Next")!.disabled).toBe(true);
      expect(rootSlot(view.container).getAttribute("data-state")).toBe("page-loading");
      expect(rootSlot(view.container).getAttribute("aria-busy")).toBe("true");
      expect(view.container.querySelector("nav")?.getAttribute("aria-busy")).toBe("true");
      expect(status(view.container)?.textContent).toBe("Loading…");
    } finally {
      await view.cleanup();
    }
  });

  test("page error preserves current page and rows, disables navigation until retry", async () => {
    const onRetry = mock(() => {});
    const failed = pagedProps({
      items: ROWS.slice(0, 2),
      error: "Page failed",
      page: 2,
      pageSize: 10,
      total: 25,
      onRetry,
    });
    const view = await mount(failed);
    try {
      expect(rowIds(view.container)).toEqual(["a", "b"]);
      expect(view.container.querySelector('[data-slot="long-list-page"]')?.textContent).toBe(
        "Page 2 of 3",
      );
      expect(buttonNamed(view.container, "Previous")!.disabled).toBe(true);
      expect(buttonNamed(view.container, "Next")!.disabled).toBe(true);
      expect(status(view.container)?.textContent).toBe("Page failed");
      expect(rootSlot(view.container).getAttribute("data-state")).toBe("error");
      const retry = buttonNamed(view.container, "Retry");
      expect(retry).not.toBeNull();
      await view.click(retry);
      expect(onRetry).toHaveBeenCalledTimes(1);

      await view.rerender(
        pagedProps({ items: ROWS.slice(0, 2), page: 2, pageSize: 10, total: 25 }),
      );
      expect(buttonNamed(view.container, "Previous")!.disabled).toBe(false);
      expect(buttonNamed(view.container, "Next")!.disabled).toBe(false);
    } finally {
      await view.cleanup();
    }
  });

  test("initial loading, empty and initial error are distinct faces", async () => {
    const loading = await mount(
      pagedProps({ items: [], loading: true, emptyState: createElement("p", null, "Nothing here") }),
    );
    try {
      expect(loading.container.textContent).toContain("Loading…");
      expect(loading.container.textContent).not.toContain("Nothing here");
      expect(buttons(loading.container)).toHaveLength(0);
      expect(rootSlot(loading.container).getAttribute("data-state")).toBe("initial-loading");
    } finally {
      await loading.cleanup();
    }

    const empty = await mount(
      pagedProps({ items: [], total: 0, emptyState: createElement("p", null, "Nothing here") }),
    );
    try {
      expect(empty.container.textContent).toContain("Nothing here");
      expect(buttons(empty.container)).toHaveLength(0);
      expect(rootSlot(empty.container).getAttribute("data-state")).toBe("empty");
    } finally {
      await empty.cleanup();
    }

    const failed = await mount(
      pagedProps({
        items: [],
        total: 0,
        error: "Initial read failed",
        emptyState: createElement("p", null, "Nothing here"),
      }),
    );
    try {
      expect(failed.container.textContent).toContain("Initial read failed");
      expect(failed.container.textContent).not.toContain("Nothing here");
      expect(buttonNamed(failed.container, "Retry")).not.toBeNull();
      expect(failed.container.querySelector("nav")).toBeNull();
    } finally {
      await failed.cleanup();
    }
  });

  test("initial-error retry moves focus to a stable control after success and to the new Retry after failure", async () => {
    const onRetry = mock(() => {});
    const view = await mount(
      pagedProps({
        items: [],
        total: 0,
        error: "Initial read failed",
        onRetry,
        emptyState: createElement("p", null, "Nothing here"),
      }),
    );
    try {
      const first = buttonNamed(view.container, "Retry")!;
      first.focus();
      expect(view.win.document.activeElement as unknown).toBe(first);
      await view.click(first);
      expect(onRetry).toHaveBeenCalledTimes(1);

      await view.rerender(
        pagedProps({
          items: [],
          total: 0,
          loading: true,
          error: "Initial read failed",
          onRetry,
          emptyState: createElement("p", null, "Nothing here"),
        }),
      );
      expect(buttonNamed(view.container, "Retry")).toBeNull();

      await view.rerender(
        pagedProps({
          items: [],
          total: 0,
          error: "Still failed",
          onRetry,
          emptyState: createElement("p", null, "Nothing here"),
        }),
      );
      const second = buttonNamed(view.container, "Retry")!;
      expect(second).not.toBe(first);
      expect(view.win.document.activeElement as unknown).toBe(second);
      await view.click(second);
      expect(onRetry).toHaveBeenCalledTimes(2);

      await view.rerender(
        pagedProps({
          items: [],
          total: 0,
          loading: true,
          error: "Still failed",
          onRetry,
          emptyState: createElement("p", null, "Nothing here"),
        }),
      );
      await view.rerender(
        pagedProps({
          items: ROWS.slice(0, 2),
          page: 1,
          pageSize: 10,
          total: 2,
          onRetry,
          emptyState: createElement("p", null, "Nothing here"),
        }),
      );
      expect(view.win.document.activeElement as unknown).toBe(
        view.container.querySelector('[data-slot="long-list-status"]'),
      );
    } finally {
      await view.cleanup();
    }
  });

  test("focus returns to the paging control after the next page resolves", async () => {
    const view = await mount(
      pagedProps({ items: ROWS.slice(0, 2), page: 1, pageSize: 10, total: 25 }),
    );
    try {
      const next = buttonNamed(view.container, "Next")!;
      next.focus();
      await view.click(next);

      await view.rerender(
        pagedProps({ items: ROWS.slice(0, 2), loading: true, page: 2, pageSize: 10, total: 25 }),
      );
      expect(buttonNamed(view.container, "Next")!.disabled).toBe(true);
      next.blur();

      await view.rerender(
        pagedProps({ items: ROWS.slice(1, 3), page: 2, pageSize: 10, total: 25 }),
      );
      expect(rowIds(view.container)).toEqual(["b", "c"]);
      expect(view.win.document.activeElement as unknown).toBe(
        buttonNamed(view.container, "Next"),
      );
    } finally {
      await view.cleanup();
    }
  });

  test("navigationDisabled blocks paged nav without busy, loading copy, or pending nav focus", async () => {
    const onPageChange = mock((_page: number) => {});
    const items = ROWS.slice(1, 3);
    const view = await mount(
      pagedProps({ items, page: 2, pageSize: 2, total: 6, onPageChange }),
    );
    try {
      const next = buttonNamed(view.container, "Next")!;
      next.focus();
      await view.click(next);
      expect(onPageChange.mock.calls).toEqual([[3]]);

      const outside = view.win.document.createElement("button");
      view.win.document.body.appendChild(outside);
      outside.focus();
      await view.rerender(
        pagedProps({ items, page: 2, pageSize: 2, total: 6, onPageChange, navigationDisabled: true }),
      );
      expect(buttonNamed(view.container, "Previous")!.disabled).toBe(true);
      expect(buttonNamed(view.container, "Next")!.disabled).toBe(true);
      expect(rootSlot(view.container).getAttribute("aria-busy")).not.toBe("true");
      expect(view.container.querySelector("nav")?.getAttribute("aria-busy")).not.toBe("true");
      expect(rootSlot(view.container).getAttribute("data-state")).toBe("ready");
      expect(status(view.container)?.textContent).not.toBe("Loading…");
      expect(status(view.container)?.textContent).toBe("3–4 / 6");
      expect(view.win.document.activeElement as unknown).toBe(outside);

      await view.rerender(
        pagedProps({ items, page: 2, pageSize: 2, total: 6, onPageChange, navigationDisabled: false }),
      );
      expect(buttonNamed(view.container, "Previous")!.disabled).toBe(false);
      expect(buttonNamed(view.container, "Next")!.disabled).toBe(false);
      expect(view.win.document.activeElement as unknown).toBe(outside);
    } finally {
      await view.cleanup();
    }
  });
});

describe("LongListPagination copy and boundaries", () => {
  test("zh-CN uses localized control, page and state copy", async () => {
    const loadMore = await mount(loadMoreProps(), "zh_CN");
    try {
      expect(buttonNamed(loadMore.container, "加载更多")).not.toBeNull();
      expect(status(loadMore.container)?.textContent).toBe("已加载 3 条");
      await loadMore.rerender(loadMoreProps({ hasMore: false }));
      expect(buttonNamed(loadMore.container, "加载更多")).toBeNull();
      expect(status(loadMore.container)?.textContent).toBe("没有更多了");
    } finally {
      await loadMore.cleanup();
    }

    const paged = await mount(
      pagedProps({ items: ROWS.slice(0, 2), page: 1, pageSize: 10, total: 25 }),
      "zh_CN",
    );
    try {
      expect(buttonNamed(paged.container, "上一页")).not.toBeNull();
      expect(buttonNamed(paged.container, "下一页")).not.toBeNull();
      expect(paged.container.querySelector('[data-slot="long-list-page"]')?.textContent).toBe(
        "第 1 / 3 页",
      );
      expect(status(paged.container)?.textContent).toBe("1–2 / 25");
    } finally {
      await paged.cleanup();
    }
  });

  test("load-more initial-error retry focuses the new Retry after repeat failure and Load more after success", async () => {
    const onRetry = mock(() => {});
    const view = await mount(
      loadMoreProps({
        items: [],
        error: "Initial read failed",
        onRetry,
        emptyState: createElement("p", null, "Nothing here"),
      }),
    );
    try {
      const first = buttonNamed(view.container, "Retry")!;
      first.focus();
      expect(view.win.document.activeElement as unknown).toBe(first);
      await view.click(first);
      expect(onRetry).toHaveBeenCalledTimes(1);

      await view.rerender(
        loadMoreProps({
          items: [],
          loading: true,
          error: "Initial read failed",
          onRetry,
          emptyState: createElement("p", null, "Nothing here"),
        }),
      );
      expect(buttonNamed(view.container, "Retry")).toBeNull();

      await view.rerender(
        loadMoreProps({
          items: [],
          error: "Still failed",
          onRetry,
          emptyState: createElement("p", null, "Nothing here"),
        }),
      );
      const second = buttonNamed(view.container, "Retry")!;
      expect(second).not.toBe(first);
      expect(view.win.document.activeElement as unknown).toBe(second);
      await view.click(second);
      expect(onRetry).toHaveBeenCalledTimes(2);

      await view.rerender(
        loadMoreProps({
          items: [],
          loading: true,
          error: "Still failed",
          onRetry,
          emptyState: createElement("p", null, "Nothing here"),
        }),
      );
      await view.rerender(
        loadMoreProps({
          items: ROWS,
          error: null,
          onRetry,
          emptyState: createElement("p", null, "Nothing here"),
        }),
      );
      expect(rowIds(view.container)).toEqual(["a", "b", "c"]);
      expect(view.win.document.activeElement as unknown).toBe(
        buttonNamed(view.container, "Load more"),
      );
    } finally {
      await view.cleanup();
    }
  });

  test("stateful caller retries load-more on the same cursor and appends without duplicates or gaps", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard");
    const host = win.document.createElement("div");
    win.document.body.appendChild(host);
    const container = host as unknown as Element;
    const root = createRoot(host as unknown as Element);
    const pending: Array<{
      cursor: string;
      resolve: (reply: AppendReply) => void;
      reject: (error: Error) => void;
    }> = [];
    const flush = async () => {
      for (let turn = 0; turn < 4; turn += 1) await act(async () => {});
    };
    try {
      await act(async () =>
        root.render(
          createElement(LoadMoreCaller, {
            request: (cursor: string) => {
              const gate = Promise.withResolvers<AppendReply>();
              pending.push({ cursor, resolve: gate.resolve, reject: gate.reject });
              return gate.promise;
            },
          }),
        ),
      );
      expect(rowIds(container)).toEqual(["a", "b"]);
      const click = async (label: string) => {
        const button = buttonNamed(container, label)!;
        await act(async () => {
          button.dispatchEvent(
            new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event,
          );
        });
        await flush();
      };

      await click("Load more");
      expect(pending.map((entry) => entry.cursor)).toEqual(["cursor-1"]);
      expect(rootSlot(container).getAttribute("data-state")).toBe("loading-more");

      await act(async () => pending[0]!.reject(new Error("network down")));
      await flush();
      expect(rowIds(container)).toEqual(["a", "b"]);
      expect(status(container)?.textContent).toBe("Load failed");
      expect(rowIds(container)).toHaveLength(2);

      await click("Retry");
      expect(pending.map((entry) => entry.cursor)).toEqual(["cursor-1", "cursor-1"]);
      expect(rowIds(container)).toEqual(["a", "b"]);
      expect(rootSlot(container).getAttribute("data-state")).toBe("loading-more");

      await act(async () => pending[1]!.resolve({ rows: [ROWS[2]!], nextCursor: null }));
      await flush();
      expect(pending.map((entry) => entry.cursor)).toEqual(["cursor-1", "cursor-1"]);
      expect(rowIds(container)).toEqual(["a", "b", "c"]);
      expect(new Set(rowIds(container)).size).toBe(3);
      expect(rootSlot(container).getAttribute("data-state")).toBe("end");
      expect(status(container)?.textContent).toBe("No more items");
      expect(buttonNamed(container, "Load more")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });

  test("renders from props only without network calls", async () => {
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error("unexpected fetch");
    }) as unknown as typeof fetch;
    const onLoadMore = mock(() => {});
    const view = await mount(loadMoreProps({ onLoadMore }));
    try {
      await view.click(buttonNamed(view.container, "Load more"));
      expect(onLoadMore).toHaveBeenCalledTimes(1);
      expect(calls).toBe(0);
    } finally {
      await view.cleanup();
      globalThis.fetch = realFetch;
    }
  });
});
