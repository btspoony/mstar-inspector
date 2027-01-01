import { describe, expect, test } from "bun:test";
import { act, createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import {
  PrQueueStream,
  groupPrQueueRows,
  prQueueGroupOf,
} from "../../src/spa/components/PrQueueStream";
import { PrQueuePage } from "../../src/spa/pages/PrQueuePage";
import { AppPullRequestsTab } from "../../src/spa/pages/AppPullRequestsTab";
import type { SpaBoot } from "../../src/spa/boot";
import { clearQueryCache } from "../../src/spa/query-cache";
import type { AppDetailSearch, PullRequestRow, ReadScope } from "../../src/spa/pages/data";
import { jsonResponse, mountView, page, press, scene } from "./pull-request-fixtures";
import { withMarkup } from "./dom";

const NOW = "2026-12-28 10:00:00";
const REPOS = ["acme/api", "acme/web"];
const BOOT: SpaBoot = { locale: "en", login: null, name: null, workspaceRef: "acme" };

function row(over: Partial<PullRequestRow> & { number: number }): PullRequestRow {
  return {
    owner: "acme",
    repo: "api",
    title: `PR ${over.number}`,
    state: "open",
    head_sha: `sha${over.number}`,
    first_seen_at: NOW,
    last_seen_at: NOW,
    reviewing: { state: "none" },
    latest_review: null,
    failure_count: 0,
    ...over,
  };
}

const ATTENTION = row({
  number: 418,
  repo: "api",
  title: "Checkout billing blocked",
  latest_review: { verdict: "blocked", reviewed_at: NOW },
});
const REVIEWING = row({
  number: 421,
  repo: "api",
  title: "Checkout live review",
  reviewing: { state: "live", head_sha: "abc1234", acquired_at: NOW },
});
const PENDING = row({
  number: 419,
  repo: "web",
  title: "Checkout pending verdict",
  latest_review: null,
});
const READY = row({
  number: 420,
  repo: "api",
  title: "Checkout passed review",
  latest_review: { verdict: "ship it", reviewed_at: NOW },
});
const DONE = row({
  number: 422,
  repo: "web",
  title: "Checkout merged",
  state: "merged",
  latest_review: { verdict: "blocked", reviewed_at: NOW },
  failure_count: 2,
});
const GROUP_ROWS = [DONE, READY, PENDING, REVIEWING, ATTENTION];

const groupOf = (item: PullRequestRow): string => prQueueGroupOf(item);

function streamProps(over: Partial<Parameters<typeof PrQueueStream>[0]> = {}) {
  return {
    locale: "zh_CN" as const,
    rows: GROUP_ROWS,
    repos: REPOS,
    repoFilter: "",
    onRepoFilterChange: () => {},
    onOpen: () => {},
    onRefresh: () => {},
    refreshing: false,
    loading: false,
    ...over,
  };
}

function ancestorHasClass(element: Element | null, className: string): boolean {
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    if (node.classList.contains(className)) return true;
  }
  return false;
}

type DispatchTarget = { dispatchEvent(event: never): unknown };

async function keydown(
  win: Window,
  target: DispatchTarget,
  key: string,
  init: Record<string, unknown> = {},
): Promise<void> {
  await act(async () => {
    target.dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      }) as never,
    );
  });
  await act(async () => {});
}

async function typeInput(
  win: Window,
  input: DispatchTarget | null | undefined,
  value: string,
): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    if (!input) return;
    setter?.call(input, value);
    input.dispatchEvent(new win.Event("input", { bubbles: true }) as never);
  });
  await act(async () => {});
}

async function waitFor(predicate: () => boolean, ticks = 40): Promise<void> {
  for (let index = 0; index < ticks && !predicate(); index += 1) {
    await act(async () => {
      await Bun.sleep(2);
    });
  }
}

function detailFetchStub(
  rows: readonly PullRequestRow[],
  calls: string[],
): typeof fetch {
  const detailScene = scene(
    { findings: page([]), reviews: page([]), failures: page([]) },
    {
      owner: "acme",
      repo: "api",
      number: 418,
      title: "Checkout billing blocked",
      state: "open",
    },
    { verdict: "blocked", reviewed_at: NOW },
  );
  return (async (input: unknown) => {
    const url = new URL(String(input), "http://localhost");
    calls.push(`${url.pathname}${url.search}`);
    if (url.pathname.endsWith("/feedback")) return jsonResponse({ items: [] });
    if (
      url.pathname.endsWith("/findings") ||
      url.pathname.endsWith("/reviews") ||
      url.pathname.endsWith("/failures")
    ) {
      const section = url.pathname.split("/").pop() as "findings" | "reviews" | "failures";
      const sectionPage = detailScene.pages[section];
      return jsonResponse({
        items: sectionPage.items,
        total: sectionPage.total,
        limit: sectionPage.limit ?? 10,
      });
    }
    if (/\/pull-requests\/[^/]+\/[^/]+\/\d+$/.test(url.pathname)) {
      return jsonResponse(detailScene.detail);
    }
    if (url.pathname.endsWith("/pull-requests")) {
      return jsonResponse({ pull_requests: rows, repos: REPOS });
    }
    return jsonResponse({});
  }) as unknown as typeof fetch;
}

describe("workspace review queue contract: 5-group truth", () => {
  test("missing, empty and whitespace verdicts map to pending", () => {
    expect(groupOf(row({ number: 1, latest_review: null }))).toBe("pending");
    expect(groupOf(row({ number: 2, latest_review: { verdict: "", reviewed_at: NOW } }))).toBe(
      "pending",
    );
    expect(groupOf(row({ number: 3, latest_review: { verdict: "   ", reviewed_at: NOW } }))).toBe(
      "pending",
    );
  });

  test("incomplete, blocked, needs fixes, failures and unknown reviewing map to attention", () => {
    expect(
      prQueueGroupOf(row({ number: 4, latest_review: { verdict: "incomplete", reviewed_at: NOW } })),
    ).toBe("attention");
    expect(
      prQueueGroupOf(row({ number: 5, latest_review: { verdict: "blocked", reviewed_at: NOW } })),
    ).toBe("attention");
    expect(
      prQueueGroupOf(
        row({ number: 6, latest_review: { verdict: "needs fixes", reviewed_at: NOW } }),
      ),
    ).toBe("attention");
    expect(
      prQueueGroupOf(
        row({
          number: 7,
          latest_review: { verdict: "ship it", reviewed_at: NOW },
          failure_count: 1,
        }),
      ),
    ).toBe("attention");
    expect(
      prQueueGroupOf(
        row({
          number: 8,
          reviewing: { state: "unknown" },
          latest_review: { verdict: "ship it", reviewed_at: NOW },
        }),
      ),
    ).toBe("attention");
  });

  test("live maps to reviewing, ship it to ready, non-open to done", () => {
    expect(
      prQueueGroupOf(
        row({
          number: 9,
          reviewing: { state: "live", head_sha: "abc1234", acquired_at: NOW },
          latest_review: { verdict: "blocked", reviewed_at: NOW },
        }),
      ),
    ).toBe("reviewing");
    expect(
      prQueueGroupOf(
        row({ number: 10, latest_review: { verdict: "ship it", reviewed_at: NOW } }),
      ),
    ).toBe("ready");
    expect(
      prQueueGroupOf(
        row({
          number: 11,
          state: "merged",
          latest_review: { verdict: "blocked", reviewed_at: NOW },
          failure_count: 3,
        }),
      ),
    ).toBe("done");
    expect(
      prQueueGroupOf(
        row({
          number: 12,
          state: "closed",
          latest_review: { verdict: "blocked", reviewed_at: NOW },
          failure_count: 4,
        }),
      ),
    ).toBe("done");
  });

  test("groupPrQueueRows orders the five groups attention, reviewing, pending, ready, done", () => {
    const groups = groupPrQueueRows(GROUP_ROWS);
    expect(groups.map((group): string => group.id)).toEqual([
      "attention",
      "reviewing",
      "pending",
      "ready",
      "done",
    ]);
  });
});

describe("workspace review queue contract: filters, groups and orbit hooks", () => {
  test("zh-CN filter tabs and group order use the revised copy and omit 可合并", async () => {
    const markup = renderToStaticMarkup(createElement(PrQueueStream, streamProps()));
    await withMarkup(markup, (container) => {
      const filters = [...container.querySelectorAll("[data-filter]")];
      expect(filters.map((element) => element.getAttribute("data-filter"))).toEqual([
        "all",
        "active",
        "attention",
        "reviewing",
        "pending",
        "ready",
        "done",
      ]);
      const labelOf = (id: string) =>
        filters.find((element) => element.getAttribute("data-filter") === id)?.textContent ?? "";
      expect(labelOf("pending")).toContain("尚无结论");
      expect(labelOf("ready")).toContain("审查通过");
      expect(labelOf("attention")).toContain("需要关注");
      expect(markup).not.toContain("可合并");

      const groups = [...container.querySelectorAll("[data-group]")].map((element) =>
        element.getAttribute("data-group"),
      );
      expect(groups).toEqual(["attention", "reviewing", "pending", "ready", "done"]);
    });
  });

  test("filter tabs, search field, repo picker and queue rows carry orbit hooks", async () => {
    const markup = renderToStaticMarkup(createElement(PrQueueStream, streamProps()));
    await withMarkup(markup, (container) => {
      const filters = [...container.querySelectorAll("[data-filter]")];
      expect(filters.length).toBeGreaterThan(0);
      expect(filters.every((element) => element.classList.contains("orbit-tab"))).toBe(true);

      const search = container.querySelector('input[type="search"]');
      expect(search).not.toBeNull();
      expect(ancestorHasClass(search, "orbit-field")).toBe(true);

      const combobox = container.querySelector('[role="combobox"]');
      expect(combobox).not.toBeNull();
      expect(ancestorHasClass(combobox, "orbit-picker")).toBe(true);

      const rows = [...container.querySelectorAll("[data-row-key]")];
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((element) => element.classList.contains("orbit-row"))).toBe(true);
      expect(rows.some((element) => element.classList.contains("orbit-ticket-notch"))).toBe(false);
    });
  });
});

describe("workspace review queue contract: keyboard focus", () => {
  test("j/k move the active row with orbit-ticket-notch, Enter opens it and / focuses search", async () => {
    const keyboardRows = [
      row({
        number: 101,
        title: "First ready row",
        latest_review: { verdict: "ship it", reviewed_at: NOW },
      }),
      row({
        number: 102,
        title: "Second ready row",
        latest_review: { verdict: "ship it", reviewed_at: NOW },
      }),
    ];
    const opened: PullRequestRow[] = [];
    const mounted = await mountView(
      createElement(
        PrQueueStream,
        streamProps({
          rows: keyboardRows,
          locale: "en",
          onOpen: (target: PullRequestRow) => opened.push(target),
        }),
      ),
    );
    try {
      const { container, win } = mounted;
      const rows = () => [...container.querySelectorAll("[data-row-key]")];
      await waitFor(() => rows().length === 2);
      expect(rows().length).toBe(2);

      await keydown(win, win.document.body, "j");
      const first = rows()[0]!;
      expect(first.getAttribute("data-active")).toBe("true");
      expect(first.classList.contains("orbit-ticket-notch")).toBe(true);
      expect(first.getAttribute("style") ?? "").not.toContain("--ticket-notch-left");

      await keydown(win, win.document.body, "j");
      const second = rows()[1]!;
      expect(second.getAttribute("data-active")).toBe("true");
      expect(second.classList.contains("orbit-ticket-notch")).toBe(true);
      expect(first.classList.contains("orbit-ticket-notch")).toBe(false);

      await keydown(win, win.document.body, "k");
      expect(rows()[0]!.getAttribute("data-active")).toBe("true");
      expect(rows()[0]!.classList.contains("orbit-ticket-notch")).toBe(true);
      expect(rows()[1]!.classList.contains("orbit-ticket-notch")).toBe(false);

      await keydown(win, win.document.body, "Enter");
      expect(opened).toHaveLength(1);
      expect(opened[0]?.number).toBe(101);

      await keydown(win, win.document.body, "/");
      const search = container.querySelector<HTMLInputElement>('input[type="search"]');
      expect(search).not.toBeNull();
      expect(win.document.activeElement === (search as unknown)).toBe(true);
    } finally {
      await mounted.unmount();
    }
  });
});

describe("workspace review queue contract: context retention", () => {
  test("list -> detail -> back preserves filter, query, repo, focused row and scroll", async () => {
    clearQueryCache();
    const calls: string[] = [];
    const rows = [ATTENTION, PENDING, READY];
    const mounted = await mountView(createElement(PrQueuePage, { boot: BOOT }), {
      fetch: detailFetchStub(rows, calls),
      url: "http://localhost/dashboard/acme/prs",
    });
    try {
      const { container, win } = mounted;
      await waitFor(() => container.querySelectorAll("[data-row-key]").length > 0);
      expect(container.querySelectorAll("[data-row-key]").length).toBeGreaterThan(0);

      const attentionFilter = () => container.querySelector('[data-filter="attention"]');
      await press(win, attentionFilter());
      expect(attentionFilter()?.getAttribute("aria-pressed")).toBe("true");

      const searchInput = () => container.querySelector<HTMLInputElement>('input[type="search"]');
      await typeInput(win, searchInput(), "checkout");
      expect(searchInput()?.value).toBe("checkout");

      await press(win, container.querySelector('[role="combobox"]'));
      const option = [...win.document.querySelectorAll('[role="option"]')].find(
        (element) => element.textContent === "acme/api",
      );
      expect(option).toBeDefined();
      await press(win, option as unknown as Element);
      await waitFor(
        () =>
          container.querySelectorAll("[data-row-key]").length > 0 &&
          container.querySelector<HTMLInputElement>('[role="combobox"]')?.value === "acme/api",
      );
      expect(container.querySelector<HTMLInputElement>('[role="combobox"]')?.value).toBe("acme/api");

      await keydown(win, win.document.body, "j");
      const active = container.querySelector('[data-row-key][data-active="true"]');
      expect(active).not.toBeNull();
      const activeKey = active?.getAttribute("data-row-key") ?? "";
      expect(activeKey).not.toBe("");

      let currentScrollY = 0;
      const scrollCalls: number[] = [];
      Object.defineProperty(win, "scrollY", {
        configurable: true,
        get: () => currentScrollY,
        set: (value: number) => {
          currentScrollY = value;
        },
      });
      Object.defineProperty(win, "scrollTo", {
        configurable: true,
        writable: true,
        value: (first?: unknown, second?: number) => {
          const top =
            typeof first === "object" && first !== null && "top" in first
              ? Number(first.top ?? 0)
              : Number(second ?? 0);
          scrollCalls.push(top);
          currentScrollY = top;
        },
      });
      currentScrollY = 420;
      win.document.documentElement.scrollTop = 420;
      win.document.body.scrollTop = 420;

      await press(win, active);
      const backButton = () =>
        [...container.querySelectorAll("button")].find(
          (button) => button.textContent === t("en", "pullRequests.backToList"),
        );
      await waitFor(
        () =>
          backButton() !== undefined &&
          container.querySelector('[data-slot="pr-detail-skeleton"]') === null,
      );
      expect(container.querySelector('[data-slot="pr-queue-stream"]')).toBeNull();
      expect(backButton()).toBeDefined();

      currentScrollY = 0;
      win.document.documentElement.scrollTop = 0;
      win.document.body.scrollTop = 0;
      await press(win, backButton());
      await waitFor(() => container.querySelectorAll("[data-row-key]").length > 0);
      const restoredScroll = () =>
        scrollCalls.includes(420) ||
        currentScrollY === 420 ||
        win.document.documentElement.scrollTop === 420 ||
        win.document.body.scrollTop === 420;
      await waitFor(
        () =>
          attentionFilter()?.getAttribute("aria-pressed") === "true" &&
          searchInput()?.value === "checkout" &&
          container.querySelector<HTMLInputElement>('[role="combobox"]')?.value === "acme/api" &&
          container
            .querySelector('[data-row-key][data-active="true"]')
            ?.getAttribute("data-row-key") === activeKey &&
          restoredScroll(),
      );

      expect(attentionFilter()?.getAttribute("aria-pressed")).toBe("true");
      expect(searchInput()?.value).toBe("checkout");
      expect(container.querySelector<HTMLInputElement>('[role="combobox"]')?.value).toBe("acme/api");
      expect(container.querySelector('[data-row-key][data-active="true"]')?.getAttribute("data-row-key")).toBe(
        activeKey,
      );
      expect(restoredScroll()).toBe(true);
    } finally {
      await mounted.unmount();
      clearQueryCache();
    }
  });

  test("scope switch resets filter, query, repo and active row", async () => {
    clearQueryCache();
    const calls: string[] = [];
    const rows = [ATTENTION, PENDING, READY];
    let setScope: (next: ReadScope) => void = () => {};
    function Harness() {
      const [scope, set] = useState<ReadScope>({ kind: "workspace" });
      const [search, setSearch] = useState<AppDetailSearch>({
        tab: "settings",
        window: "30",
        repo: "",
        pr: "",
      });
      setScope = set;
      return createElement(AppPullRequestsTab, {
        locale: "en",
        scope,
        search,
        onSearch: setSearch,
      });
    }
    const mounted = await mountView(createElement(Harness), {
      fetch: detailFetchStub(rows, calls),
    });
    try {
      const { container, win } = mounted;
      await waitFor(() => container.querySelectorAll("[data-row-key]").length > 0);
      expect(container.querySelectorAll("[data-row-key]").length).toBeGreaterThan(0);

      await press(win, container.querySelector('[data-filter="attention"]'));
      expect(container.querySelector('[data-filter="attention"]')?.getAttribute("aria-pressed")).toBe(
        "true",
      );
      const searchInput = () => container.querySelector<HTMLInputElement>('input[type="search"]');
      await typeInput(win, searchInput(), "checkout");
      expect(searchInput()?.value).toBe("checkout");

      await press(win, container.querySelector('[role="combobox"]'));
      const option = [...win.document.querySelectorAll('[role="option"]')].find(
        (element) => element.textContent === "acme/api",
      );
      expect(option).toBeDefined();
      await press(win, option as unknown as Element);
      await waitFor(
        () =>
          container.querySelectorAll("[data-row-key]").length > 0 &&
          container.querySelector<HTMLInputElement>('[role="combobox"]')?.value === "acme/api",
      );
      await keydown(win, win.document.body, "j");
      expect(container.querySelector('[data-row-key][data-active="true"]')).not.toBeNull();

      await act(async () => setScope({ kind: "target", targetId: "2" }));
      await waitFor(() => container.querySelectorAll("[data-row-key]").length > 0);
      for (let tick = 0; tick < 6; tick += 1) {
        await act(async () => {
          await Bun.sleep(0);
        });
      }
      const targetReads = calls.filter((url) => url.includes("/targets/2/pull-requests"));
      expect(targetReads.length).toBeGreaterThan(0);
      expect(targetReads.every((url) => !url.includes("repo="))).toBe(true);
      expect(container.querySelector('[data-filter="all"]')?.getAttribute("aria-pressed")).toBe("true");
      expect(searchInput()?.value).toBe("");
      expect(container.querySelector('[data-row-key][data-active="true"]')).toBeNull();

      await act(async () => setScope({ kind: "workspace" }));
      await waitFor(() => container.querySelectorAll("[data-row-key]").length > 0);
      for (let tick = 0; tick < 6; tick += 1) {
        await act(async () => {
          await Bun.sleep(0);
        });
      }
      expect(container.querySelector('[data-filter="all"]')?.getAttribute("aria-pressed")).toBe("true");
      expect(searchInput()?.value).toBe("");
      expect(container.querySelector<HTMLInputElement>('[role="combobox"]')?.value).toBe(
        t("en", "pullRequests.filterRepoAll"),
      );
      expect(container.querySelector('[data-row-key][data-active="true"]')).toBeNull();
    } finally {
      await mounted.unmount();
      clearQueryCache();
    }
  });
});

describe("workspace review queue contract: repo deep link", () => {
  test("?repo= sets the repo combobox and carries the repo filter param in the list request", async () => {
    clearQueryCache();
    const calls: string[] = [];
    const rows = [ATTENTION, PENDING, READY];
    const mounted = await mountView(createElement(PrQueuePage, { boot: BOOT }), {
      fetch: detailFetchStub(rows, calls),
      url: "http://localhost/dashboard/acme/prs?repo=acme/api",
    });
    try {
      const { container } = mounted;
      const combobox = () => container.querySelector<HTMLInputElement>('[role="combobox"]');
      await waitFor(
        () => container.querySelectorAll("[data-row-key]").length > 0 && combobox()?.value === "acme/api",
      );
      expect(combobox()?.value).toBe("acme/api");
      expect(calls.some((url) => url.includes("/pull-requests?repo=acme%2Fapi"))).toBe(true);
    } finally {
      await mounted.unmount();
      clearQueryCache();
    }
  });
});
