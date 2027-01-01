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
import { parsePullRequestList, type PullRequestRow } from "../../src/spa/pages/data";
import { mountView, press } from "./pull-request-fixtures";
import { withMarkup } from "./dom";

const NOW = "2026-12-28 10:00:00";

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

const LIVE = row({
  number: 41,
  title: "Stream review in flight",
  reviewing: { state: "live", head_sha: "abc1234def567", acquired_at: NOW },
});
const BLOCKED = row({
  number: 418,
  title: "Blocked billing export",
  latest_review: {
    verdict: "Blocked",
    reviewed_at: NOW,
    round: 3,
    severity_counts: { must_fix: 2, should_fix: 1, may_fix: 4, nit: 1 },
  },
});
const NEEDS_FIXES = row({
  number: 42,
  owner: "acme",
  repo: "web",
  title: "Needs fixes parser",
  latest_review: { verdict: "needs fixes", reviewed_at: NOW },
  failure_count: 1,
});
const FAIL_ONLY = row({
  number: 43,
  title: "Ship it with failed run",
  latest_review: { verdict: "ship it", reviewed_at: NOW },
  failure_count: 2,
});
const SHIP = row({
  number: 7,
  repo: "web",
  title: "Revert cache change",
  latest_review: { verdict: "ship it", reviewed_at: NOW },
});
const EMPTY_VERDICT = row({
  number: 8,
  title: "Awaiting verdict",
  latest_review: { verdict: "", reviewed_at: NOW },
});
const MERGED_NEEDS_FIXES = row({
  number: 60,
  state: "merged",
  title: "Merged despite old verdict",
  latest_review: { verdict: "needs fixes", reviewed_at: NOW, score: 0 },
  failure_count: 3,
});
const CLOSED_FAILURES = row({
  number: 61,
  state: "closed",
  title: "Closed with failures",
  latest_review: { verdict: "Blocked", reviewed_at: NOW },
  failure_count: 4,
});
const CLOSED_UNKNOWN = row({
  number: 62,
  state: "closed",
  title: "Closed unknown review",
  reviewing: { state: "unknown" },
  latest_review: { verdict: "ship it", reviewed_at: NOW },
});
const OPEN_UNKNOWN = row({
  number: 63,
  title: "Open unknown review",
  reviewing: { state: "unknown" },
  latest_review: { verdict: "ship it", reviewed_at: NOW },
});

const ALL_ROWS = [LIVE, BLOCKED, NEEDS_FIXES, FAIL_ONLY, SHIP, EMPTY_VERDICT];
const FOUR_GROUP_ROWS = [...ALL_ROWS, MERGED_NEEDS_FIXES, CLOSED_FAILURES];
const REPOS = ["acme/api", "acme/web"];

function rowKey(item: PullRequestRow): string {
  return `${item.owner}/${item.repo}/${item.number}`;
}

const rowKeys = (container: HTMLElement): string[] =>
  [...container.querySelectorAll("[data-row-key]")].map((el) => el.getAttribute("data-row-key") ?? "");

const activeKeys = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('[data-row-key][data-active="true"]')].map(
    (el) => el.getAttribute("data-row-key") ?? "",
  );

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

async function typeInput(win: Window, input: DispatchTarget | null | undefined, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    if (!input) return;
    setter?.call(input, value);
    input.dispatchEvent(new win.Event("input", { bubbles: true }) as never);
  });
  await act(async () => {});
}

function renderStreamProps(over: Partial<Parameters<typeof PrQueueStream>[0]> = {}) {
  return {
    locale: "en" as const,
    rows: ALL_ROWS,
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

describe("Atelier Stream grouping (pure)", () => {
  test("5-group assignment: live reviewing, non-open done, attention signals, missing/empty verdict pending", () => {
    expect(prQueueGroupOf(LIVE)).toBe("reviewing");
    expect(prQueueGroupOf({ ...LIVE, failure_count: 3, latest_review: { verdict: "blocked", reviewed_at: NOW } })).toBe("reviewing");
    expect(prQueueGroupOf(BLOCKED)).toBe("attention");
    expect(prQueueGroupOf(NEEDS_FIXES)).toBe("attention");
    expect(prQueueGroupOf({ ...BLOCKED, number: 99, latest_review: { verdict: "Needs-Fixes", reviewed_at: NOW } })).toBe("attention");
    expect(prQueueGroupOf(FAIL_ONLY)).toBe("attention");
    expect(prQueueGroupOf(OPEN_UNKNOWN)).toBe("attention");
    expect(prQueueGroupOf(SHIP)).toBe("ready");
    expect(prQueueGroupOf(EMPTY_VERDICT)).toBe("pending");
    expect(prQueueGroupOf({ ...SHIP, number: 98, latest_review: null })).toBe("pending");

    // merged/closed NEVER enter attention or ready, even with needs fixes / failures.
    expect(prQueueGroupOf(MERGED_NEEDS_FIXES)).toBe("done");
    expect(prQueueGroupOf(CLOSED_FAILURES)).toBe("done");
    expect(prQueueGroupOf(CLOSED_UNKNOWN)).toBe("done");
    expect(prQueueGroupOf({ ...SHIP, number: 9, state: "closed", latest_review: null })).toBe("done");
  });

  test("merged/closed rows with a stale live lock always group into done and keep active/group counts consistent", async () => {
    const lock = { state: "live" as const, head_sha: "stale-live-sha", acquired_at: NOW };
    const mergedLive = row({
      number: 70,
      state: "merged",
      title: "Merged with retained live lock",
      reviewing: lock,
      latest_review: { verdict: "Blocked", reviewed_at: NOW },
    });
    const closedLive = row({
      number: 71,
      state: "closed",
      title: "Closed with retained live lock",
      reviewing: lock,
    });
    expect(prQueueGroupOf(mergedLive)).toBe("done");
    expect(prQueueGroupOf(closedLive)).toBe("done");

    const rows = [LIVE, BLOCKED, SHIP, mergedLive, closedLive];
    const { container, win, unmount } = await mountView(
      createElement(PrQueueStream, renderStreamProps({ rows })),
    );
    try {
      const count = (id: string) =>
        container.querySelector(`[data-filter="${id}"] [data-slot="filter-count"]`)?.textContent;
      expect(count("all")).toBe("5");
      expect(count("active")).toBe("3");
      expect(count("reviewing")).toBe("1");
      expect(count("attention")).toBe("1");
      expect(count("ready")).toBe("1");
      expect(count("done")).toBe("2");
      expect([...container.querySelectorAll("[data-group]")].map((s) => s.getAttribute("data-group"))).toEqual([
        "attention",
        "reviewing",
        "ready",
        "done",
      ]);
      for (const ended of [mergedLive, closedLive]) {
        const els = container.querySelectorAll(`[data-row-key="${rowKey(ended)}"]`);
        expect(els).toHaveLength(1);
        expect(els[0]?.closest("[data-group]")?.getAttribute("data-group")).toBe("done");
      }
      await press(win, container.querySelector('[data-filter="reviewing"]'));
      expect(rowKeys(container)).toEqual([rowKey(LIVE)]);
      await press(win, container.querySelector('[data-filter="done"]'));
      expect(rowKeys(container).sort()).toEqual([rowKey(mergedLive), rowKey(closedLive)].sort());
    } finally {
      await unmount();
    }
  });

  test("groupPrQueueRows orders Attention -> Reviewing -> Pending -> Ready -> Done and drops empty groups", () => {
    const groups = groupPrQueueRows([SHIP, MERGED_NEEDS_FIXES, BLOCKED, CLOSED_FAILURES, LIVE, NEEDS_FIXES, EMPTY_VERDICT]);
    expect(groups.map((g) => g.id)).toEqual(["attention", "reviewing", "pending", "ready", "done"]);
    expect(groups[0]?.rows.map((r) => r.number)).toEqual([418, 42]);
    expect(groups[1]?.rows.map((r) => r.number)).toEqual([41]);
    expect(groups[2]?.rows.map((r) => r.number)).toEqual([8]);
    expect(groups[3]?.rows.map((r) => r.number)).toEqual([7]);
    expect(groups[4]?.rows.map((r) => r.number)).toEqual([60, 61]);

    const onlyReady = groupPrQueueRows([SHIP, EMPTY_VERDICT]);
    expect(onlyReady.map((g) => g.id)).toEqual(["pending", "ready"]);
  });
});

describe("Atelier Stream rendering and toolbar", () => {
  test("default filter is all (全部) with 7 pills and per-filter counts; merged/closed render only under done", async () => {
    const { container, win, unmount } = await mountView(
      createElement(PrQueueStream, renderStreamProps({ rows: FOUR_GROUP_ROWS, locale: "zh_CN" })),
    );
    try {
      const pill = (id: string) => container.querySelector(`[data-filter="${id}"]`);
      const pills = [...container.querySelectorAll("[data-filter]")];
      expect(pills.map((el) => el.getAttribute("data-filter"))).toEqual([
        "all",
        "active",
        "attention",
        "reviewing",
        "pending",
        "ready",
        "done",
      ]);
      expect(pill("all")?.getAttribute("aria-pressed")).toBe("true");
      expect(pill("all")?.textContent).toContain(t("zh_CN", "pullRequests.filterStateAll"));
      expect(pill("all")?.querySelector('[data-slot="filter-count"]')?.textContent).toBe("8");
      expect(pill("active")?.querySelector('[data-slot="filter-count"]')?.textContent).toBe("6");
      expect(pill("reviewing")?.querySelector('[data-slot="filter-count"]')?.textContent).toBe("1");
      expect(pill("attention")?.querySelector('[data-slot="filter-count"]')?.textContent).toBe("3");
      expect(pill("pending")?.querySelector('[data-slot="filter-count"]')?.textContent).toBe("1");
      expect(pill("ready")?.querySelector('[data-slot="filter-count"]')?.textContent).toBe("1");
      expect(pill("done")?.querySelector('[data-slot="filter-count"]')?.textContent).toBe("2");

      // Default "all" renders all 5 groups, and merged/closed only sit in done.
      expect([...container.querySelectorAll("[data-group]")].map((s) => s.getAttribute("data-group"))).toEqual([
        "attention",
        "reviewing",
        "pending",
        "ready",
        "done",
      ]);
      for (const ended of [MERGED_NEEDS_FIXES, CLOSED_FAILURES]) {
        const rowEls = container.querySelectorAll(`[data-row-key="${rowKey(ended)}"]`);
        expect(rowEls).toHaveLength(1);
        expect(rowEls[0]?.closest("[data-group]")?.getAttribute("data-group")).toBe("done");
      }
      expect(container.querySelector('[data-group="attention"]')?.textContent).not.toContain(MERGED_NEEDS_FIXES.title);
      expect(container.querySelector('[data-group="ready"]')?.textContent).not.toContain(MERGED_NEEDS_FIXES.title);

      await press(win, pill("done"));
      expect(pill("done")?.getAttribute("aria-pressed")).toBe("true");
      expect(pill("all")?.getAttribute("aria-pressed")).toBe("false");
      expect(rowKeys(container).sort()).toEqual([rowKey(MERGED_NEEDS_FIXES), rowKey(CLOSED_FAILURES)].sort());
      expect(container.querySelector('[data-group="attention"]')).toBeNull();
      expect(container.querySelector('[data-group="ready"]')).toBeNull();

      await press(win, pill("active"));
      expect(rowKeys(container)).toHaveLength(6);
      expect(container.querySelector('[data-group="done"]')).toBeNull();

      await press(win, pill("attention"));
      expect(rowKeys(container).sort()).toEqual(
        [rowKey(BLOCKED), rowKey(NEEDS_FIXES), rowKey(FAIL_ONLY)].sort(),
      );
    } finally {
      await unmount();
    }
  });

  test("repository combobox fires onRepoFilterChange and counts follow repoFilter", async () => {
    const changes: string[] = [];
    function Harness() {
      const [repoFilter, setRepoFilter] = useState("");
      const scopedRows =
        repoFilter === ""
          ? ALL_ROWS
          : ALL_ROWS.filter((row) => `${row.owner}/${row.repo}` === repoFilter);
      return createElement(PrQueueStream, {
        ...renderStreamProps(),
        rows: scopedRows,
        repoFilter,
        onRepoFilterChange: (next: string) => {
          changes.push(next);
          setRepoFilter(next);
        },
      });
    }
    const { container, win, unmount } = await mountView(createElement(Harness));
    try {
      await press(win, container.querySelector('[role="combobox"]'));
      const allOption = [...win.document.querySelectorAll('[role="option"]')].find(
        (el) => el.textContent === t("en", "pullRequests.filterRepoAll"),
      );
      expect(allOption).toBeDefined();

      await press(win, [...win.document.querySelectorAll('[role="option"]')].find(
        (el) => el.textContent === "acme/web",
      ) as unknown as Element);
      expect(changes).toEqual(["acme/web"]);
      expect(container.querySelector('[data-filter="all"] [data-slot="filter-count"]')?.textContent).toBe("2");
      expect(container.querySelector('[data-filter="attention"] [data-slot="filter-count"]')?.textContent).toBe("1");
      expect(container.querySelector('[data-filter="ready"] [data-slot="filter-count"]')?.textContent).toBe("1");
      expect(container.querySelector('[data-filter="reviewing"] [data-slot="filter-count"]')?.textContent).toBe("0");
      expect(rowKeys(container).sort()).toEqual([rowKey(NEEDS_FIXES), rowKey(SHIP)].sort());

      // Selecting the "all repositories" option resets the filter back to "".
      await press(win, container.querySelector('[role="combobox"]'));
      await press(win, [...win.document.querySelectorAll('[role="option"]')].find(
        (el) => el.textContent === t("en", "pullRequests.filterRepoAll"),
      ) as unknown as Element);
      expect(changes).toEqual(["acme/web", ""]);
      expect(rowKeys(container)).toHaveLength(ALL_ROWS.length);
    } finally {
      await unmount();
    }
  });

  test("search matches #number, title and owner/repo case-insensitively", async () => {
    const { container, win, unmount } = await mountView(
      createElement(PrQueueStream, renderStreamProps()),
    );
    try {
      const input = container.querySelector('input[type="search"]');
      await typeInput(win, input, "#418");
      expect(rowKeys(container)).toEqual([rowKey(BLOCKED)]);

      await typeInput(win, input, "bIlLiNg ExPoRt");
      expect(rowKeys(container)).toEqual([rowKey(BLOCKED)]);

      await typeInput(win, input, "ACME/WEB");
      expect(rowKeys(container).sort()).toEqual(
        [rowKey(NEEDS_FIXES), rowKey(SHIP)].sort(),
      );
    } finally {
      await unmount();
    }
  });

  test("refresh button keeps the pullRequests.refreshAria label and calls onRefresh", async () => {
    let refreshes = 0;
    const { container, win, unmount } = await mountView(
      createElement(
        PrQueueStream,
        renderStreamProps({ onRefresh: () => { refreshes += 1; } }),
      ),
    );
    try {
      const button = container.querySelector(
        `button[aria-label="${t("en", "pullRequests.refreshAria")}"]`,
      );
      expect(button).not.toBeNull();
      await press(win, button);
      expect(refreshes).toBe(1);
    } finally {
      await unmount();
    }
  });
});

describe("Atelier Stream keyboard triage and field honesty", () => {
  test("no pre-highlight before keyboard; j/k move highlight and Enter opens the highlighted row", async () => {
    const opened: PullRequestRow[] = [];
    const { container, win, unmount } = await mountView(
      createElement(PrQueueStream, renderStreamProps({ onOpen: (r: PullRequestRow) => opened.push(r) })),
    );
    try {
      expect(activeKeys(container)).toEqual([]);
      await keydown(win, win, "Enter");
      expect(opened).toEqual([]);

      await keydown(win, win, "j");
      expect(activeKeys(container)).toEqual([rowKey(BLOCKED)]);
      await keydown(win, win, "j");
      expect(activeKeys(container)).toEqual([rowKey(NEEDS_FIXES)]);
      expect(
        container.querySelector(`[data-row-key="${rowKey(NEEDS_FIXES)}"]`)?.getAttribute("aria-selected"),
      ).toBe("true");

      await keydown(win, win, "k");
      expect(activeKeys(container)).toEqual([rowKey(BLOCKED)]);

      await keydown(win, win, "j");
      await keydown(win, win, "Enter");
      expect(opened).toEqual([NEEDS_FIXES]);
    } finally {
      await unmount();
    }
  });

  test("j/k move DOM focus to the active row with stable ids; Enter from row focus opens once and button focus does not double-open", async () => {
    const opened: PullRequestRow[] = [];
    const { container, win, unmount } = await mountView(
      createElement(PrQueueStream, renderStreamProps({ onOpen: (r: PullRequestRow) => opened.push(r) })),
    );
    try {
      const liveEl = container.querySelector(`[data-row-key="${rowKey(LIVE)}"]`) as HTMLElement;
      const blockedEl = container.querySelector(`[data-row-key="${rowKey(BLOCKED)}"]`) as HTMLElement;
      const needsFixesEl = container.querySelector(`[data-row-key="${rowKey(NEEDS_FIXES)}"]`) as HTMLElement;
      expect(liveEl.id).toBeTruthy();
      expect(blockedEl.id).toBeTruthy();
      expect(liveEl.id).not.toBe(blockedEl.id);

      await keydown(win, win, "j");
      expect(win.document.activeElement === (blockedEl as unknown)).toBe(true);
      await keydown(win, win, "j");
      expect(win.document.activeElement === (needsFixesEl as unknown)).toBe(true);
      expect(needsFixesEl.getAttribute("aria-selected")).toBe("true");

      await keydown(win, needsFixesEl, "Enter");
      expect(opened).toEqual([NEEDS_FIXES]);

      const titleButton = needsFixesEl.querySelector("button") as HTMLButtonElement;
      expect(titleButton).not.toBeNull();
      await act(async () => titleButton.focus());
      await keydown(win, titleButton, "Enter");
      expect(opened).toEqual([NEEDS_FIXES]);
      await press(win, titleButton);
      expect(opened).toEqual([NEEDS_FIXES, NEEDS_FIXES]);

      await keydown(win, win, "k");
      expect(win.document.activeElement === (blockedEl as unknown)).toBe(true);
    } finally {
      await unmount();
    }
  });

  test("row DOM ids stay distinct for punctuation-colliding keys and keyboard triage resolves the focused row", async () => {
    const dotRepo = row({ number: 1, owner: "acme", repo: "web.app", title: "Dot repo PR" });
    const dashRepo = row({ number: 1, owner: "acme", repo: "web-app", title: "Dash repo PR" });
    const opened: PullRequestRow[] = [];
    const { container, win, unmount } = await mountView(
      createElement(
        PrQueueStream,
        renderStreamProps({
          rows: [dotRepo, dashRepo],
          repos: ["acme/web.app", "acme/web-app"],
          onOpen: (r: PullRequestRow) => opened.push(r),
        }),
      ),
    );
    try {
      const dotEl = container.querySelector(`[data-row-key="${rowKey(dotRepo)}"]`) as HTMLElement;
      const dashEl = container.querySelector(`[data-row-key="${rowKey(dashRepo)}"]`) as HTMLElement;
      expect(dotEl.id).not.toBe(dashEl.id);

      await keydown(win, win, "j");
      expect(win.document.activeElement === (dotEl as unknown)).toBe(true);
      await keydown(win, win, "j");
      expect(win.document.activeElement === (dashEl as unknown)).toBe(true);
      await keydown(win, dashEl, "Enter");
      expect(opened).toEqual([dashRepo]);

      await keydown(win, win, "k");
      expect(win.document.activeElement === (dotEl as unknown)).toBe(true);
      await keydown(win, dotEl, "Enter");
      expect(opened).toEqual([dashRepo, dotRepo]);
    } finally {
      await unmount();
    }
  });

  test("keyboard triage ignores input/select/textarea/contenteditable focus and open dialogs", async () => {
    const opened: PullRequestRow[] = [];
    const { container, win, unmount } = await mountView(
      createElement(PrQueueStream, renderStreamProps({ onOpen: (r: PullRequestRow) => opened.push(r) })),
    );
    try {
      const doc = win.document;
      const targets: DispatchTarget[] = [];
      for (const tag of ["input", "select", "textarea"]) {
        const el = doc.createElement(tag);
        doc.body.appendChild(el);
        targets.push(el);
      }
      const editable = doc.createElement("div");
      editable.setAttribute("contenteditable", "true");
      doc.body.appendChild(editable);
      targets.push(editable);

      for (const target of targets) {
        await keydown(win, target, "j");
        await keydown(win, target, "Enter");
      }
      expect(activeKeys(container)).toEqual([]);
      expect(opened).toEqual([]);

      await keydown(win, win, "j", { metaKey: true });
      expect(activeKeys(container)).toEqual([]);

      const dialog = doc.createElement("div");
      dialog.setAttribute("role", "dialog");
      doc.body.appendChild(dialog);
      await keydown(win, win, "j");
      await keydown(win, win, "Enter");
      expect(activeKeys(container)).toEqual([]);
      expect(opened).toEqual([]);
      dialog.remove();

      await keydown(win, win, "j");
      expect(activeKeys(container)).toEqual([rowKey(BLOCKED)]);
    } finally {
      await unmount();
    }
  });

  test("/ focuses the PR search input outside fields, but never hijacks input, textarea or contenteditable focus", async () => {
    const { container, win, unmount } = await mountView(
      createElement(PrQueueStream, renderStreamProps()),
    );
    try {
      const search = container.querySelector('input[type="search"]') as HTMLInputElement;
      expect(search).not.toBeNull();

      const focusableTargets: Array<DispatchTarget & { focus(): void; blur(): void }> = [];
      for (const tag of ["input", "textarea"]) {
        const el = win.document.createElement(tag);
        win.document.body.appendChild(el);
        focusableTargets.push(el);
      }
      const editable = win.document.createElement("div");
      editable.setAttribute("contenteditable", "true");
      win.document.body.appendChild(editable);
      focusableTargets.push(editable);

      for (const target of focusableTargets) {
        await act(async () => target.focus());
        expect(win.document.activeElement === (target as unknown)).toBe(true);
        let event: KeyboardEvent | null = null;
        await act(async () => {
          event = new win.KeyboardEvent("keydown", {
            key: "/",
            bubbles: true,
            cancelable: true,
          }) as unknown as KeyboardEvent;
          target.dispatchEvent(event as never);
        });
        expect(event!.defaultPrevented).toBe(false);
        expect(win.document.activeElement === (target as unknown)).toBe(true);
        expect(search.value).toBe("");
        target.blur();
      }

      await act(async () => (win.document.body as unknown as HTMLElement).focus());
      await keydown(win, win.document.body, "/");
      expect(win.document.activeElement === (search as unknown)).toBe(true);
    } finally {
      await unmount();
    }
  });

  test("p1 row hierarchy: line 1 #N + title + inline pills, line 2 muted repo · sha7 · @author, time in Updated column", () => {
    const withAuthor = { ...BLOCKED, head_sha: "a4c9f12abcd", author_login: "dana" };
    const mergedAuthored = { ...MERGED_NEEDS_FIXES, author_login: "mika", head_sha: "deadbeef123" };
    const markup = renderToStaticMarkup(
      createElement(PrQueueStream, renderStreamProps({ rows: [LIVE, OPEN_UNKNOWN, withAuthor, mergedAuthored] })),
    );
    return withMarkup(markup, (container) => {
      for (const item of [LIVE, OPEN_UNKNOWN, withAuthor, mergedAuthored]) {
        const rowEl = container.querySelector(`[data-row-key="${rowKey(item)}"]`) as HTMLElement;
        expect(rowEl).not.toBeNull();
        const line1 = rowEl.querySelector('[data-slot="queue-line-1"]') as HTMLElement;
        const line2 = rowEl.querySelector('[data-slot="queue-line-2"]') as HTMLElement;
        expect(line1).not.toBeNull();
        expect(line2).not.toBeNull();
        expect(line1.className).toContain("flex-wrap");
        expect(line1.textContent).toContain(`#${item.number}`);
        expect(line1.textContent).not.toContain(item.repo);
        const titleButton = line1.querySelector("button") as HTMLButtonElement;
        expect(titleButton).not.toBeNull();
        expect(titleButton.textContent).toBe(item.title);
        expect(line2.contains(titleButton)).toBe(false);

        // Line 2 meta: owner/repo · head_sha(7) · @author · relative time.
        expect(line2.textContent).toContain(`${item.owner}/${item.repo}`);
        if (item.head_sha !== "") {
          expect(line2.textContent).toContain(item.head_sha.slice(0, 7));
        }
        if (item.author_login) expect(line2.textContent).toContain(`@${item.author_login}`);
        else expect(line2.textContent).not.toContain("@");
        expect(line2.querySelector('[data-slot="queue-zone-time"]')).toBeNull();
        expect(rowEl.querySelector('[data-slot="queue-zone-time"]')).not.toBeNull();
      }
      expect(container.querySelector(`[data-row-key="${rowKey(LIVE)}"] [data-slot="queue-reverify"]`)?.textContent)
        .toBe(t("en", "pullRequests.reverifyBadge"));
      expect(container.querySelector(`[data-row-key="${rowKey(withAuthor)}"] [data-slot="queue-reverify"]`)).toBeNull();
      expect(container.querySelector(`[data-row-key="${rowKey(mergedAuthored)}"] [data-slot="queue-merged"]`)?.textContent)
        .toBe(t("en", "pullRequests.mergedBadge"));
      expect(container.querySelector(`[data-row-key="${rowKey(OPEN_UNKNOWN)}"] [data-slot="queue-inline-reviewing"]`)).not.toBeNull();
      expect(container.querySelector('[data-slot="queue-confidence"]')).toBeNull();
    });
  });

  test("groups render in .pn rounded cards with uppercase borderless headers and amber pulse on Reviewing", () => {
    const markup = renderToStaticMarkup(
      createElement(PrQueueStream, renderStreamProps({ rows: FOUR_GROUP_ROWS })),
    );
    return withMarkup(markup, (container) => {
      const sections = [...container.querySelectorAll("[data-group]")];
      expect(sections).toHaveLength(5);
      for (const section of sections) {
        const header = section.firstElementChild as HTMLElement;
        const card = section.querySelector('[role="table"]') as HTMLElement;
        expect(header.className).toContain("uppercase");
        expect(header.className).not.toContain("border-b");
        expect(card.className).toContain("rounded-(--radius-control)");
        expect(card.className).toContain("border-(--border-subtle)");
        expect(card.className).toContain("bg-(--surface-card)");
        expect(card.className).toContain("overflow-hidden");
      }
      const reviewingHeader = container.querySelector('[data-group="reviewing"] > div') as HTMLElement;
      expect(reviewingHeader.querySelector(".animate-pulse.bg-\\(--tone-warn-fg\\), span.animate-pulse")).not.toBeNull();
      const attentionHeader = container.querySelector('[data-group="attention"] > div') as HTMLElement;
      expect(attentionHeader.querySelector(".animate-pulse")).toBeNull();

      for (const chip of container.querySelectorAll("[data-filter]")) {
        expect(chip.className).toContain("orbit-tab");
        expect(chip.className).toContain("px-2");
        expect(chip.className).not.toContain("rounded-md");
        expect(chip.className).not.toContain("border");
      }
      const search = container.querySelector('input[type="search"]') as HTMLElement;
      expect(search.className).toContain("h-(--control-h-field)");
      expect(search.parentElement?.querySelector("svg")).not.toBeNull();
    });
  });

  test("right summary uses single .sc score and .bg pills; solid chart severity dots hide when all zero", () => {
    const scoreRow = row({
      number: 71,
      title: "Scored row",
      latest_review: { verdict: "ship it", reviewed_at: NOW, round: 2, score: 91 },
    });
    const scoreZero = row({
      number: 72,
      title: "Zero score row",
      latest_review: { verdict: "pass", reviewed_at: NOW, score: 0, severity_counts: { must_fix: 0, should_fix: 0, nit: 0 } },
    });
    const partialSeverity = row({
      number: 73,
      title: "Partial severity",
      latest_review: {
        verdict: "pass",
        reviewed_at: NOW,
        severity_counts: { must_fix: 0, should_fix: 5, nit: 0 },
      },
    });
    const markup = renderToStaticMarkup(
      createElement(PrQueueStream, renderStreamProps({ rows: [BLOCKED, scoreRow, scoreZero, partialSeverity] })),
    );
    return withMarkup(markup, (container) => {
      const rowEl = (item: PullRequestRow) =>
        container.querySelector(`[data-row-key="${rowKey(item)}"]`) as HTMLElement;

      const verdict = rowEl(BLOCKED).querySelector('[data-slot="queue-verdict"]') as HTMLElement;
      const round = rowEl(BLOCKED).querySelector('[data-slot="queue-round"]') as HTMLElement;
      expect(verdict.textContent).toBe("Blocked");
      expect(verdict.className).not.toContain("rounded-(--radius-pill)");
      expect(verdict.className).not.toContain("border-(--tone-danger-border)");
      const verdictBadge = verdict.querySelector('[data-slot="status-badge"]') as HTMLElement;
      expect(verdictBadge).not.toBeNull();
      expect(verdictBadge.getAttribute("data-strength")).toBe("bare");
      expect(verdictBadge.getAttribute("data-tone")).toBe("danger");
      expect(verdictBadge.className).toContain("text-(--tone-danger-fg)");
      expect(round.textContent).toBe("R3");
      expect(round.className).toContain("rounded-(--radius-pill)");
      expect(round.className).toContain("border-(--border-default)");

      for (const [item, score, tone] of [[scoreRow, "91", "success"], [scoreZero, "0", "danger"]] as const) {
        const scoreEl = rowEl(item).querySelector('[data-slot="queue-score"]') as HTMLElement;
        expect(scoreEl.textContent).toBe(score);
        expect(scoreEl.getAttribute("data-tone")).toBe(tone);
        expect(scoreEl.className).toContain("min-w-9");
        expect(scoreEl.className).toContain("h-6");
        expect(scoreEl.className).toContain("font-bold");
        expect(scoreEl.className).toContain("font-mono");
      }

      const sevBlocked = rowEl(BLOCKED).querySelector('[data-slot="queue-severity"]') as HTMLElement;
      const sevItems = [...sevBlocked.querySelectorAll<HTMLElement>("[data-severity]")];
      expect(sevItems.map((el) => el.getAttribute("data-severity"))).toEqual(["must_fix", "should_fix", "may_fix", "nit"]);
      expect(sevItems.map((el) => el.textContent?.trim())).toEqual(["2", "1", "4", "1"]);
      const dots = sevItems.map((el) => el.querySelector("span")?.className ?? "");
      expect(dots[0]).toContain("bg-(--chart-4)");
      expect(dots[1]).toContain("bg-(--chart-3)");
      expect(dots[2]).toContain("bg-(--chart-6)");
      expect(dots[3]).toContain("bg-(--chart-5)");

      const sevPartial = rowEl(partialSeverity).querySelector('[data-slot="queue-severity"]') as HTMLElement;
      expect(sevPartial.textContent?.trim()).toBe("5");

      const zeroSevZone = rowEl(scoreZero).querySelector('[data-slot="queue-zone-severity"]') as HTMLElement;
      expect(zeroSevZone).not.toBeNull();
      expect(zeroSevZone.querySelector('[data-slot="queue-severity"]')).toBeNull();
      expect(zeroSevZone.textContent).toBe("");
      expect(container.querySelector('[data-slot="queue-confidence"]')).toBeNull();
    });
  });

  test("may_fix-only rows render purple chart-6 dot + digit and never —", () => {
    const mayOnly = row({
      number: 74,
      title: "May fix only",
      latest_review: {
        verdict: "ship it",
        reviewed_at: NOW,
        severity_counts: { must_fix: 0, should_fix: 0, may_fix: 4, nit: 0 },
      },
    });
    const markup = renderToStaticMarkup(
      createElement(PrQueueStream, renderStreamProps({ rows: [mayOnly, BLOCKED] })),
    );
    return withMarkup(markup, (container) => {
      const mayEl = container.querySelector(`[data-row-key="${rowKey(mayOnly)}"]`) as HTMLElement;
      const sevMay = mayEl.querySelector('[data-slot="queue-severity"]') as HTMLElement;
      const mayItems = [...sevMay.querySelectorAll<HTMLElement>("[data-severity]")];
      expect(mayItems).toHaveLength(1);
      expect(mayItems[0]?.getAttribute("data-severity")).toBe("may_fix");
      expect(mayItems[0]?.textContent?.trim()).toBe("4");
      expect(mayItems[0]?.title).toBe(t("en", "pullRequests.severityMayFix"));
      expect(mayItems[0]?.querySelector("span")?.className).toContain("bg-(--chart-6)");
      expect(sevMay.textContent).not.toContain("—");
    });
  });

  test("failure badge renders localized 失败 ×N in red only when failure_count > 0", () => {
    const markup = renderToStaticMarkup(
      createElement(PrQueueStream, renderStreamProps({ rows: [FAIL_ONLY, SHIP], locale: "zh_CN" })),
    );
    return withMarkup(markup, (container) => {
      const failed = container.querySelector(`[data-row-key="${rowKey(FAIL_ONLY)}"]`) as HTMLElement;
      const clean = container.querySelector(`[data-row-key="${rowKey(SHIP)}"]`) as HTMLElement;
      const badge = failed.querySelector('[data-slot="queue-failures"]') as HTMLElement;
      expect(badge).not.toBeNull();
      expect(badge.textContent).toBe(t("zh_CN", "pullRequests.failureCountBadge", { count: 2 }));
      expect(badge.textContent).toContain("失败 ×2");
      expect(badge.className).toContain("text-(--tone-danger-fg)");
      expect(clean.querySelector('[data-slot="queue-failures"]')).toBeNull();
    });
  });
});

describe("PullRequestRow optional latest_review fields", () => {
  test("parser accepts round/severity_counts optionally and never rejects rows on bad values", () => {
    const base = { ...LIVE, latest_review: { verdict: "ship it", reviewed_at: NOW } };
    const parsed = parsePullRequestList({
      pull_requests: [
        {
          ...base,
          number: 101,
          latest_review: {
            verdict: "needs fixes",
            reviewed_at: NOW,
            round: 4,
            score: 88.5,
            severity_counts: { must_fix: 1, should_fix: 2, may_fix: 3, nit: 0 },
          },
        },
        {
          ...base,
          number: 102,
          latest_review: { verdict: "blocked", reviewed_at: NOW, round: "four", score: "high", severity_counts: "bad" },
        },
        {
          ...base,
          number: 103,
          latest_review: { verdict: "blocked", reviewed_at: NOW, score: Number.NaN, severity_counts: { must_fix: "x" } },
        },
      ],
    });
    expect(parsed?.rows.map((r) => r.number)).toEqual([101, 102, 103]);
    expect(parsed?.rows[0]?.latest_review?.round).toBe(4);
    expect(parsed?.rows[0]?.latest_review?.score).toBe(88.5);
    expect(parsed?.rows[1]?.latest_review?.score ?? null).toBeNull();
    expect(parsed?.rows[2]?.latest_review?.score ?? null).toBeNull();
    expect(parsed?.rows[1]?.latest_review?.round ?? null).toBeNull();
  });

  test("wire-shaped list rows from the store producer render populated Round and non-zero severity digits", async () => {
    const wireRow = {
      number: 501,
      owner: "acme",
      repo: "api",
      title: "Real producer row",
      state: "open",
      head_sha: "sha-wire",
      first_seen_at: NOW,
      last_seen_at: NOW,
      reviewing: { state: "none" },
      failure_count: 0,
      latest_review: {
        verdict: "needs fixes",
        reviewed_at: NOW,
        round: 4,
        score: 76,
        severity_counts: { "must-fix": 2, "should-fix": 0, "may-fix": 3, nit: 1 },
      },
    };
    const parsed = parsePullRequestList({ pull_requests: [wireRow], repos: ["acme/api"] });
    expect(parsed).not.toBeNull();
    const { container, unmount } = await mountView(
      createElement(PrQueueStream, renderStreamProps({ rows: parsed!.rows, repos: parsed!.repos })),
      { url: "http://localhost/dashboard/acme/prs" },
    );
    try {
      const rowEl = container.querySelector('[data-row-key="acme/api/501"]');
      expect(rowEl?.querySelector('[data-slot="queue-round"]')?.textContent).toBe("R4");
      expect(rowEl?.querySelector('[data-slot="queue-score"]')?.textContent).toBe("76");
      const severity = rowEl?.querySelector('[data-slot="queue-severity"]') as HTMLElement;
      expect(severity).not.toBeNull();
      const items = [...severity.querySelectorAll("[data-severity]")];
      expect(items.map((el) => el.getAttribute("data-severity"))).toEqual(["must_fix", "may_fix", "nit"]);
      expect(items.map((el) => el.textContent)).toEqual(["2", "3", "1"]);
    } finally {
      await unmount();
    }
  });
});

describe("AC-4 PR Queue hero polish", () => {
  test("score pill preserves 0 and maps 0/59/60/79/80/94 to danger/danger/warn/warn/success/success semantic faces", () => {
    const scores = [0, 59, 60, 79, 80, 94] as const;
    const expectedTones = ["danger", "danger", "warn", "warn", "success", "success"] as const;
    const rows = [
      ...scores.map((score, index) =>
        row({
          number: 900 + index,
          latest_review: { verdict: "ship it", reviewed_at: NOW, score },
        }),
      ),
      row({ number: 999, latest_review: { verdict: "ship it", reviewed_at: NOW, score: null } }),
    ];
    const markup = renderToStaticMarkup(
      createElement(PrQueueStream, renderStreamProps({ rows })),
    );
    return withMarkup(markup, (container) => {
      scores.forEach((score, index) => {
        const tone = expectedTones[index]!;
        const el = container.querySelector(
          `[data-row-key="acme/api/${900 + index}"] [data-slot="queue-score"]`,
        ) as HTMLElement;
        expect(el).not.toBeNull();
        expect(el.textContent).toBe(String(score));
        expect(el.getAttribute("data-tone")).toBe(tone);
        expect(el.className).toContain(`bg-(--tone-${tone}-bg)`);
        expect(el.className).toContain(`border-(--tone-${tone}-border)`);
        expect(el.className).toContain(`text-(--tone-${tone}-fg)`);
        expect(el.className).not.toContain("truncate");
      });
      expect(
        container.querySelector('[data-row-key="acme/api/999"] [data-slot="queue-score"]'),
      ).toBeNull();
    });
  });

  test("verdict labels localize to 审查通过/需修复/阻断/未完成 in zh_CN and concise English in en", () => {
    const verdicts = ["ship it", "needs fixes", "blocked", "incomplete"] as const;
    const rows = verdicts.map((verdict, index) =>
      row({ number: 910 + index, latest_review: { verdict, reviewed_at: NOW } }),
    );
    const labelsFor = (locale: "en" | "zh_CN") => {
      const markup = renderToStaticMarkup(
        createElement(PrQueueStream, renderStreamProps({ rows, locale })),
      );
      return withMarkup(markup, (container) =>
        verdicts.map(
          (_, index) =>
            container.querySelector(
              `[data-row-key="acme/api/${910 + index}"] [data-slot="queue-verdict"]`,
            )?.textContent,
        ),
      );
    };
    return Promise.all([labelsFor("zh_CN"), labelsFor("en")]).then(([zh, en]) => {
      expect(zh).toEqual(["审查通过", "需修复", "阻断", "未完成"]);
      expect(en).toEqual(["Passed", "Needs fixes", "Blocked", "Incomplete"]);
    });
  });

  test("single-score contract: confidence fields never render a queue-confidence pill", () => {
    const reviewBase = { verdict: "ship it", reviewed_at: NOW };
    const rows = [
      row({ number: 920, latest_review: { ...reviewBase, score: 88, confidence_pct: 92, confidence_tier: "high" } }),
      row({ number: 921, latest_review: { ...reviewBase, score: 55, confidence_pct: 0, confidence_tier: "low" } }),
      row({ number: 922, latest_review: { ...reviewBase, confidence_pct: 88 } }),
      row({ number: 923, latest_review: { ...reviewBase, confidence_tier: "medium" } }),
      row({ number: 924, latest_review: { ...reviewBase } }),
      row({ number: 925, latest_review: null }),
    ];
    const markup = renderToStaticMarkup(
      createElement(PrQueueStream, renderStreamProps({ rows })),
    );
    return withMarkup(markup, (container) => {
      expect(container.querySelector('[data-slot="queue-confidence"]')).toBeNull();
      expect(container.querySelector('[data-row-key="acme/api/920"] [data-slot="queue-score"]')?.textContent).toBe("88");
      expect(container.querySelector('[data-row-key="acme/api/921"] [data-slot="queue-score"]')?.textContent).toBe("55");
      expect(container.querySelector('[data-row-key="acme/api/922"] [data-slot="queue-score"]')).toBeNull();
    });
  });

  test("parser defensively handles confidence_pct / confidence_tier / calibration_status without throwing or faking", () => {
    const wire = (number: number, latest: Record<string, unknown>) => ({
      ...LIVE,
      number,
      latest_review: { verdict: "ship it", reviewed_at: NOW, ...latest },
    });
    const parsed = parsePullRequestList({
      pull_requests: [
        wire(930, { confidence_pct: 76, confidence_tier: "mid", calibration_status: "calibrated" }),
        wire(931, {}),
        wire(932, { confidence_pct: "76", confidence_tier: 12, calibration_status: { ok: 1 } }),
        wire(933, { confidence_pct: Number.NaN, confidence_tier: "   ", calibration_status: "" }),
        wire(934, { confidence_pct: -1 }),
        wire(935, { confidence_pct: 101 }),
        wire(936, { confidence_pct: Number.POSITIVE_INFINITY }),
      ],
    });

    const rows = parsed!.rows;
    expect(rows.map((r) => r.number)).toEqual([930, 931, 932, 933, 934, 935, 936]);
    expect(rows[0]?.latest_review).toMatchObject({
      confidence_pct: 76,
      confidence_tier: "mid",
      calibration_status: "calibrated",
    });
    for (const r of rows.slice(1)) {
      expect(r.latest_review).not.toBeNull();
      expect(r.latest_review?.confidence_pct ?? null).toBeNull();
      expect(r.latest_review?.confidence_tier ?? null).toBeNull();
      expect(r.latest_review?.calibration_status ?? null).toBeNull();
    }

    const markup = renderToStaticMarkup(
      createElement(PrQueueStream, renderStreamProps({ rows })),
    );
    return withMarkup(markup, (container) => {
      expect(container.querySelector('[data-slot="queue-confidence"]')).toBeNull();
      expect(container.querySelector('[data-row-key="acme/api/930"]')).not.toBeNull();
    });
  });

  test("375px rows keep 4 zones with no truncation and wrap safely around long content", async () => {
    const longRow = row({
      number: 940,
      owner: "very-long-organization-name",
      repo: "an-extremely-long-repository-slug-for-pr-queue",
      title: "A very long pull request title that must wrap cleanly on a 375px viewport without truncation",
      failure_count: 12,
      latest_review: {
        verdict: "needs fixes",
        reviewed_at: NOW,
        round: 12,
        score: 59,
        confidence_pct: 48,
        confidence_tier: "low",
        severity_counts: { must_fix: 10, should_fix: 12, may_fix: 30, nit: 40 },
      },
    });
    const { container, win, unmount } = await mountView(
      createElement(PrQueueStream, renderStreamProps({ rows: [longRow], locale: "zh_CN" })),
    );
    Object.defineProperty(win, "innerWidth", { value: 375, configurable: true });
    try {
      const rowEl = container.querySelector('[data-row-key="very-long-organization-name/an-extremely-long-repository-slug-for-pr-queue/940"]') as HTMLElement;
      expect(rowEl).not.toBeNull();
      for (const zone of ["queue-zone-pr", "queue-zone-summary", "queue-zone-severity", "queue-zone-time"]) {
        const zoneEl = rowEl.querySelector(`[data-slot="${zone}"]`) as HTMLElement;
        expect(zoneEl).not.toBeNull();
        expect(zoneEl.className).toContain("min-w-0");
      }
      expect(rowEl.querySelectorAll(".truncate")).toHaveLength(0);
      expect(rowEl.className).toContain("grid-cols-[minmax(0,1.38fr)_minmax(210px,1fr)_52px_48px_72px]");
      expect(rowEl.className).toContain("mobile:grid-cols-[minmax(0,1fr)_auto]");
      expect(rowEl.querySelector('[data-slot="queue-zone-summary"]')?.className).toContain("flex-wrap");
      expect(rowEl.querySelector('[data-slot="queue-line-1"]')?.className).toContain("flex-wrap");
      const titleButton = rowEl.querySelector('[data-slot="queue-line-1"] button') as HTMLButtonElement;
      expect(titleButton.className).toContain("break-words");
      expect(titleButton.textContent).toBe(longRow.title);
      expect(container.querySelector('[data-slot="pr-queue-stream"]')?.className).toContain("min-w-0");
    } finally {
      await unmount();
    }
  });

  test("filter no-match renders localized noMatchTitle (无匹配拉取请求) while unfiltered empty keeps emptyTitle", async () => {
    const zh = renderToStaticMarkup(
      createElement(PrQueueStream, renderStreamProps({ rows: [], locale: "zh_CN" })),
    );
    await withMarkup(zh, (container) => {
      expect(container.textContent).toContain(t("zh_CN", "pullRequests.emptyTitle"));
      expect(container.textContent).not.toContain(t("zh_CN", "pullRequests.noMatchTitle"));
    });

    const { container, win, unmount } = await mountView(
      createElement(PrQueueStream, renderStreamProps({ locale: "zh_CN" })),
    );
    try {
      await typeInput(win, container.querySelector('input[type="search"]'), "no-such-pr-zzz");
      expect(container.textContent).toContain("无匹配拉取请求");
      expect(container.textContent).not.toContain(t("zh_CN", "pullRequests.emptyTitle"));
      expect(container.querySelector("[data-row-key]")).toBeNull();
    } finally {
      await unmount();
    }
  });

  test("hideRepoFilter omits the repository combobox and hides closed magnifier icon", async () => {
    const { container, unmount } = await mountView(
      createElement(PrQueueStream, renderStreamProps({ hideRepoFilter: true })),
    );
    try {
      expect(container.querySelector('[role="combobox"]')).toBeNull();
      expect(container.querySelectorAll('input[type="search"]')).toHaveLength(1);
    } finally {
      await unmount();
    }

    const open = await mountView(createElement(PrQueueStream, renderStreamProps()));
    try {
      expect(open.container.querySelector('[data-slot="combobox-search-icon"]')).toBeNull();
      await press(open.win, open.container.querySelector('[role="combobox"]'));
      expect(open.container.querySelector('[data-slot="combobox-search-icon"]')).not.toBeNull();
      expect(open.container.querySelector('[data-slot="searchable-combobox"] > div')?.className).toContain("h-(--control-h-md)");
    } finally {
      await open.unmount();
    }
  });
});
