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

const ALL_ROWS = [LIVE, BLOCKED, NEEDS_FIXES, FAIL_ONLY, SHIP, EMPTY_VERDICT];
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
  test("group assignment uses only live reviewing, verdict and failure_count", () => {
    expect(prQueueGroupOf(LIVE)).toBe("reviewing");
    expect(prQueueGroupOf({ ...LIVE, failure_count: 3, latest_review: { verdict: "blocked", reviewed_at: NOW } })).toBe("reviewing");
    expect(prQueueGroupOf(BLOCKED)).toBe("attention");
    expect(prQueueGroupOf(NEEDS_FIXES)).toBe("attention");
    expect(prQueueGroupOf({ ...BLOCKED, number: 99, latest_review: { verdict: "Needs-Fixes", reviewed_at: NOW } })).toBe("attention");
    expect(prQueueGroupOf(FAIL_ONLY)).toBe("attention");
    expect(prQueueGroupOf(SHIP)).toBe("ready");
    expect(prQueueGroupOf(EMPTY_VERDICT)).toBe("ready");
    expect(prQueueGroupOf({ ...SHIP, number: 9, state: "closed", latest_review: null })).toBe("ready");
  });

  test("groupPrQueueRows orders Reviewing -> Needs attention -> Ready and drops empty groups", () => {
    const groups = groupPrQueueRows([SHIP, BLOCKED, LIVE, NEEDS_FIXES, EMPTY_VERDICT]);
    expect(groups.map((g) => g.id)).toEqual(["reviewing", "attention", "ready"]);
    expect(groups[0]?.rows.map((r) => r.number)).toEqual([41]);
    expect(groups[1]?.rows.map((r) => r.number)).toEqual([418, 42]);
    expect(groups[2]?.rows.map((r) => r.number)).toEqual([7, 8]);

    const onlyReady = groupPrQueueRows([SHIP, EMPTY_VERDICT]);
    expect(onlyReady.map((g) => g.id)).toEqual(["ready"]);
  });
});

describe("Atelier Stream rendering and toolbar", () => {
  test("renders non-empty groups in contract order with the 2px pulsing reviewing rail and dot", async () => {
    const markup = renderToStaticMarkup(createElement(PrQueueStream, renderStreamProps()));
    await withMarkup(markup, (container) => {
      const sections = [...container.querySelectorAll("[data-group]")];
      expect(sections.map((s) => s.getAttribute("data-group"))).toEqual([
        "reviewing",
        "attention",
        "ready",
      ]);
      const reviewingRow = sections[0]?.querySelector("[data-row-key]");
      const rail = reviewingRow?.querySelector('[data-slot="queue-rail"]');
      expect(rail?.className).toContain("w-0.5");
      expect(rail?.className).toContain("bg-(--tone-accent-fg)");
      expect(reviewingRow?.querySelector('[data-slot="queue-breathing-dot"]')).not.toBeNull();
    });

    const onlyReadyMarkup = renderToStaticMarkup(
      createElement(PrQueueStream, renderStreamProps({ rows: [SHIP] })),
    );
    await withMarkup(onlyReadyMarkup, (container) => {
      expect(container.querySelectorAll("[data-group]")).toHaveLength(1);
      expect(container.querySelector("[data-group]")?.getAttribute("data-group")).toBe("ready");
    });
  });

  test("state pills carry live counts and filter visible rows", async () => {
    const { container, win, unmount } = await mountView(
      createElement(PrQueueStream, renderStreamProps()),
    );
    try {
      const pill = (id: string) => container.querySelector(`[data-filter="${id}"]`);
      expect(pill("all")?.textContent).toContain("6");
      expect(pill("reviewing")?.textContent).toContain("1");
      expect(pill("attention")?.textContent).toContain("3");
      expect(pill("ready")?.textContent).toContain("2");

      await press(win, pill("attention"));
      expect(pill("attention")?.getAttribute("aria-pressed")).toBe("true");
      expect(rowKeys(container).sort()).toEqual(
        [rowKey(BLOCKED), rowKey(NEEDS_FIXES), rowKey(FAIL_ONLY)].sort(),
      );
      expect(container.querySelector('[data-group="reviewing"]')).toBeNull();

      await press(win, pill("all"));
      expect(rowKeys(container)).toHaveLength(6);
    } finally {
      await unmount();
    }
  });

  test("repository select fires onRepoFilterChange and counts follow repoFilter", async () => {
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
      const option = [...win.document.querySelectorAll('[role="option"]')].find(
        (el) => el.textContent === "acme/web",
      );
      await press(win, option as unknown as Element);
      expect(changes).toEqual(["acme/web"]);
      // Repo-filtered rows are #42 (attention) and #7 (ready): all=2, attention=1, ready=1.
      expect(container.querySelector('[data-filter="all"]')?.textContent).toContain("2");
      expect(container.querySelector('[data-filter="attention"]')?.textContent).toContain("1");
      expect(container.querySelector('[data-filter="ready"]')?.textContent).toContain("1");
      expect(container.querySelector('[data-filter="reviewing"]')?.textContent).toContain("0");
      expect(rowKeys(container).sort()).toEqual([rowKey(NEEDS_FIXES), rowKey(SHIP)].sort());
    } finally {
      await unmount();
    }
  });

  test("search matches #number, title and owner/repo case-insensitively", async () => {
    const { container, win, unmount } = await mountView(
      createElement(PrQueueStream, renderStreamProps()),
    );
    try {
      const input = container.querySelector("input");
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
  test("j/k move highlight and Enter opens the highlighted row", async () => {
    const opened: PullRequestRow[] = [];
    const { container, win, unmount } = await mountView(
      createElement(PrQueueStream, renderStreamProps({ onOpen: (r: PullRequestRow) => opened.push(r) })),
    );
    try {
      expect(activeKeys(container)).toEqual([rowKey(LIVE)]);
      await keydown(win, win, "j");
      expect(activeKeys(container)).toEqual([rowKey(BLOCKED)]);
      expect(
        container.querySelector(`[data-row-key="${rowKey(BLOCKED)}"]`)?.getAttribute("aria-selected"),
      ).toBe("true");

      await keydown(win, win, "k");
      expect(activeKeys(container)).toEqual([rowKey(LIVE)]);

      await keydown(win, win, "j");
      await keydown(win, win, "Enter");
      expect(opened).toEqual([BLOCKED]);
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
      expect(liveEl.id).toBeTruthy();
      expect(blockedEl.id).toBeTruthy();
      expect(liveEl.id).not.toBe(blockedEl.id);

      await keydown(win, win, "j");
      expect(win.document.activeElement === (blockedEl as unknown)).toBe(true);
      expect(blockedEl.getAttribute("aria-selected")).toBe("true");
      expect(blockedEl.getAttribute("data-active")).toBe("true");
      expect(liveEl.getAttribute("aria-selected")).toBe("false");
      expect(liveEl.getAttribute("data-active")).toBe("false");

      await keydown(win, blockedEl, "Enter");
      expect(opened).toEqual([BLOCKED]);

      const titleButton = blockedEl.querySelector("button") as HTMLButtonElement;
      expect(titleButton).not.toBeNull();
      await act(async () => titleButton.focus());
      await keydown(win, titleButton, "Enter");
      expect(opened).toEqual([BLOCKED]);
      await press(win, titleButton);
      expect(opened).toEqual([BLOCKED, BLOCKED]);

      await keydown(win, win, "k");
      expect(win.document.activeElement === (liveEl as unknown)).toBe(true);
      expect(liveEl.getAttribute("aria-selected")).toBe("true");
      expect(liveEl.getAttribute("data-active")).toBe("true");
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
      expect(dotEl).not.toBeNull();
      expect(dashEl).not.toBeNull();
      expect(dotEl.id).toBeTruthy();
      expect(dotEl.id).not.toBe(dashEl.id);
      expect(win.document.getElementById(dotEl.id) === (dotEl as unknown)).toBe(true);
      expect(win.document.getElementById(dashEl.id) === (dashEl as unknown)).toBe(true);

      await keydown(win, win, "j");
      expect(win.document.activeElement === (dashEl as unknown)).toBe(true);
      expect(dashEl.getAttribute("data-active")).toBe("true");
      expect(dotEl.getAttribute("data-active")).toBe("false");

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
      expect(activeKeys(container)).toEqual([rowKey(LIVE)]);
      expect(opened).toEqual([]);

      await keydown(win, win, "j", { metaKey: true });
      expect(activeKeys(container)).toEqual([rowKey(LIVE)]);

      const dialog = doc.createElement("div");
      dialog.setAttribute("role", "dialog");
      doc.body.appendChild(dialog);
      await keydown(win, win, "j");
      await keydown(win, win, "Enter");
      expect(activeKeys(container)).toEqual([rowKey(LIVE)]);
      expect(opened).toEqual([]);
      dialog.remove();

      await keydown(win, win, "j");
      expect(activeKeys(container)).toEqual([rowKey(BLOCKED)]);
    } finally {
      await unmount();
    }
  });

  test("rows render R{round} and must/should/nit only when present, never may_fix or fabricated fields", async () => {
    const markup = renderToStaticMarkup(createElement(PrQueueStream, renderStreamProps()));
    await withMarkup(markup, (container) => {
      const blockedRow = container.querySelector(`[data-row-key="${rowKey(BLOCKED)}"]`);
      expect(blockedRow?.textContent).toContain("R3");
      const sev = blockedRow?.querySelector('[data-slot="queue-severity"]');
      expect(sev).not.toBeNull();
      expect(sev?.textContent).toContain("must");
      expect(sev?.textContent).toContain("2");
      expect(sev?.textContent).toContain("should");
      expect(sev?.textContent).toContain("1");
      expect(sev?.textContent).toContain("nit");
      expect(sev?.textContent?.toLowerCase()).not.toContain("may");

      const plainRow = container.querySelector(`[data-row-key="${rowKey(SHIP)}"]`);
      expect(plainRow?.textContent).toContain("ship it");
      expect(plainRow?.querySelector('[data-slot="queue-failures"]')?.textContent?.trim()).toBe("0");
      expect(plainRow?.querySelector('[data-slot="queue-round"]')).toBeNull();
      expect(plainRow?.querySelector('[data-slot="queue-severity"]')).toBeNull();
      expect(plainRow?.textContent).not.toContain("R3");

      expect(container.textContent).not.toContain("Stage");
      expect(container.textContent?.toLowerCase()).not.toContain("duration");
      expect(container.textContent).not.toContain("$");
    });
  });

  test("rows stay two-line below xl and switch to a single nowrap desktop flex line at xl", async () => {
    const markup = renderToStaticMarkup(createElement(PrQueueStream, renderStreamProps()));
    await withMarkup(markup, (container) => {
      const rows = [...container.querySelectorAll("[data-row-key]")];
      expect(rows.length).toBe(ALL_ROWS.length);
      for (const rowEl of rows) {
        const rowClasses = rowEl.className.split(/\s+/);
        const line1 = rowEl.querySelector('[data-slot="queue-line-1"]');
        const line2 = rowEl.querySelector('[data-slot="queue-line-2"]');
        expect(line1).not.toBeNull();
        expect(line2).not.toBeNull();
        expect(line1?.nextElementSibling).toBe(line2 as Element);
        expect(line1?.className).toContain("flex-nowrap");
        expect(line2?.className).toContain("flex-nowrap");
        // Fixed single-line layout only engages at xl (1280px), never at md/lg where it overflows.
        expect(rowClasses).toContain("xl:flex-row");
        expect(rowClasses).toContain("xl:flex-nowrap");
        expect(rowClasses).not.toContain("md:flex-row");
        expect(rowClasses).not.toContain("md:flex-nowrap");
        expect(rowClasses).not.toContain("lg:flex-nowrap");

        expect(line1?.querySelector("button")?.className).toContain("truncate");
        expect(line1?.className.split(/\s+/)).toContain("xl:flex-1");
        expect(line2?.querySelector('[data-slot="queue-verdict"]')?.className.split(/\s+/)).toContain("xl:w-28");
        expect(line2?.querySelector('[data-slot="queue-verdict"]')?.className.split(/\s+/)).not.toContain("md:w-28");
        expect(line2?.querySelector('[data-slot="queue-failures"]')?.className.split(/\s+/)).toContain("xl:w-12");
        const stateCell = line2?.querySelector('[data-slot="status-badge"]')?.parentElement;
        expect(stateCell?.className.split(/\s+/)).toContain("xl:w-16");
        expect(stateCell?.className.split(/\s+/)).toContain("shrink-0");
      }

      const reviewingRow = container.querySelector(`[data-row-key="${rowKey(LIVE)}"]`);
      const rail = reviewingRow?.querySelector('[data-slot="queue-rail"]');
      const dot = reviewingRow?.querySelector('[data-slot="queue-breathing-dot"]');
      const line1 = reviewingRow?.querySelector('[data-slot="queue-line-1"]');
      expect(line1?.contains(rail ?? null)).toBe(true);
      expect(line1?.contains(dot ?? null)).toBe(true);

      const blockedRow = container.querySelector(`[data-row-key="${rowKey(BLOCKED)}"]`);
      expect(blockedRow?.querySelector('[data-slot="queue-line-2"]')?.textContent).toContain("must");
      const plainLine2 = container
        .querySelector(`[data-row-key="${rowKey(SHIP)}"]`)
        ?.querySelector('[data-slot="queue-line-2"]');
      expect(plainLine2?.querySelector('[data-slot="queue-severity"]')).toBeNull();
      expect(plainLine2?.textContent).toContain("—");
      expect(plainLine2?.textContent).toContain("ship it");
    });
  });

  test("column header and desktop trailing cells share the same xl fixed column widths", async () => {
    const markup = renderToStaticMarkup(createElement(PrQueueStream, renderStreamProps()));
    await withMarkup(markup, (container) => {
      const header = container.querySelector('[data-slot="queue-column-header"]');
      const headerClasses = header?.className.split(/\s+/) ?? [];
      expect(header).not.toBeNull();
      expect(headerClasses).toContain("xl:flex");
      expect(headerClasses).toContain("hidden");
      expect(headerClasses).not.toContain("lg:flex");
      expect(headerClasses).not.toContain("md:flex");
      const headerCells = [...(header?.querySelectorAll("[data-column]") ?? [])];
      expect(headerCells.map((cell) => cell.getAttribute("data-column"))).toEqual([
        "pr",
        "state",
        "reviewing",
        "round",
        "severity",
        "verdict",
        "lastSeen",
        "failures",
      ]);
      expect(headerCells.map((cell) => cell.textContent?.trim())).toEqual([
        t("en", "pullRequests.columnPr"),
        t("en", "pullRequests.columnState"),
        t("en", "pullRequests.columnReviewing"),
        t("en", "pullRequests.columnRound"),
        t("en", "pullRequests.filterSeverity"),
        t("en", "pullRequests.columnVerdict"),
        t("en", "pullRequests.columnLastSeen"),
        t("en", "pullRequests.columnFailures"),
      ]);
      const expectedWidths: Record<string, string> = {
        state: "xl:w-16",
        reviewing: "xl:w-40",
        round: "xl:w-12",
        severity: "xl:w-40",
        verdict: "xl:w-28",
        lastSeen: "xl:w-24",
        failures: "xl:w-12",
      };
      const firstRowLine2 = container.querySelector('[data-row-key] [data-slot="queue-line-2"]');
      for (const cell of headerCells.slice(1)) {
        const col = cell.getAttribute("data-column") ?? "";
        const classes = cell.className.split(/\s+/);
        expect(classes).toContain(expectedWidths[col]!);
        expect(classes).toContain("block");
        const rowCell = firstRowLine2?.querySelector(`[data-column="${col}"]`);
        expect(rowCell?.className.split(/\s+/)).toContain(expectedWidths[col]!);
      }
      for (const col of ["round", "verdict", "lastSeen"]) {
        const classes = firstRowLine2?.querySelector(`[data-column="${col}"]`)?.className.split(/\s+/);
        expect(classes).toContain("hidden");
        expect(classes).not.toContain("md:block");
      }
      expect(firstRowLine2?.querySelector('[data-column="round"]')?.className.split(/\s+/)).toContain("xl:block");
      expect(firstRowLine2?.querySelector('[data-column="verdict"]')?.className.split(/\s+/)).toContain("xl:block");
      const headerLastSeen = headerCells.find((el) => el.getAttribute("data-column") === "lastSeen");
      expect(headerLastSeen?.textContent).toBe(t("en", "pullRequests.columnLastSeen"));

      const input = container.querySelector('input[type="search"]');
      expect(input?.className).toContain("w-72");
      expect(input?.getAttribute("placeholder")).toBe(t("en", "pullRequests.searchPlaceholder"));
    });
  });

  test("reviewing badge cell clips overflow inside xl:w-40 so badge text cannot spill into round cell", async () => {
    const markup = renderToStaticMarkup(createElement(PrQueueStream, renderStreamProps()));
    await withMarkup(markup, (container) => {
      const liveRow = container.querySelector(`[data-row-key="${rowKey(LIVE)}"]`);
      const badge = [...(liveRow?.querySelectorAll('[data-slot="status-badge"]') ?? [])].find((el) =>
        (el.textContent ?? "").includes(t("en", "pullRequests.reviewingHead", { head: "abc1234" })),
      );
      const cell = badge?.parentElement;
      const classes = cell?.className.split(/\s+/) ?? [];
      expect(classes).toContain("hidden");
      expect(classes).toContain("xl:inline-flex");
      expect(classes).toContain("xl:w-40");
      expect(classes).toContain("overflow-hidden");
      expect(classes).not.toContain("md:w-40");
      const roundCell = cell?.nextElementSibling;
      expect(roundCell?.className.split(/\s+/)).toContain("xl:w-12");
      expect(roundCell?.textContent?.trim()).toBe("—");
    });
  });

  test("mobile-mounted unknown review state stays visibly distinct while live badge stays hidden below xl", async () => {
    const unknownRow = row({
      number: 55,
      reviewing: { state: "unknown" },
      latest_review: { verdict: "ship it", reviewed_at: NOW },
    });
    const { container, win, unmount } = await mountView(
      createElement(PrQueueStream, renderStreamProps({ rows: [LIVE, unknownRow, SHIP] })),
      { url: "http://localhost/dashboard/acme/prs" },
    );
    Object.defineProperty(win, "innerWidth", { configurable: true, value: 375 });
    Object.defineProperty(win, "innerHeight", { configurable: true, value: 812 });
    try {
      const unknownEl = container.querySelector(`[data-row-key="${rowKey(unknownRow)}"]`);
      const line2 = unknownEl?.querySelector('[data-slot="queue-line-2"]');
      const cue = line2?.querySelector('[data-slot="queue-reviewing-unknown"]');
      expect(cue).not.toBeNull();
      expect(cue?.classList.contains("hidden")).toBe(false);
      expect(cue?.classList.contains("xl:hidden")).toBe(true);
      expect(cue?.textContent).toContain(t("en", "pullRequests.reviewingUnknown"));
      expect(cue?.getAttribute("title")).toBe(t("en", "pullRequests.reviewingUnknownHint"));
      // No hidden ancestor between the cue and the row: visible on mobile line 2.
      let parent = cue?.parentElement ?? null;
      while (parent && parent !== unknownEl) {
        expect(parent.classList.contains("hidden")).toBe(false);
        parent = parent.parentElement;
      }
      // Unknown row sits in Ready, not Reviewing, yet still carries the cue.
      expect(unknownEl?.closest("[data-group]")?.getAttribute("data-group")).toBe("ready");

      // Live row keeps rail/dot on mobile and hides only the verbose badge cell below xl.
      const liveEl = container.querySelector(`[data-row-key="${rowKey(LIVE)}"]`);
      expect(liveEl?.querySelector('[data-slot="queue-reviewing-unknown"]')).toBeNull();
      expect(liveEl?.querySelector('[data-slot="queue-rail"]')).not.toBeNull();
      const liveBadge = liveEl?.querySelector('[data-strength="quiet"][data-tone="accent"]');
      const liveBadgeCell = liveBadge?.parentElement;
      expect(liveBadgeCell?.classList.contains("hidden")).toBe(true);
      expect(liveBadgeCell?.classList.contains("xl:inline-flex")).toBe(true);

      // Idle row gets neither the unknown cue nor an unknown badge.
      const idleEl = container.querySelector(`[data-row-key="${rowKey(SHIP)}"]`);
      expect(idleEl?.querySelector('[data-slot="queue-reviewing-unknown"]')).toBeNull();
      expect(idleEl?.textContent).not.toContain(t("en", "pullRequests.reviewingUnknown"));
    } finally {
      await unmount();
    }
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
            severity_counts: { must_fix: 1, should_fix: 2, may_fix: 3, nit: 0 },
          },
        },
        {
          ...base,
          number: 102,
          latest_review: { verdict: "blocked", reviewed_at: NOW, round: "four", severity_counts: "bad" },
        },
        {
          ...base,
          number: 103,
          latest_review: { verdict: "blocked", reviewed_at: NOW, severity_counts: { must_fix: "x" } },
        },
      ],
    });
    expect(parsed?.rows.map((r) => r.number)).toEqual([101, 102, 103]);
    expect(parsed?.rows[0]?.latest_review?.round).toBe(4);
    expect(parsed?.rows[0]?.latest_review?.severity_counts?.must_fix).toBe(1);
    expect(parsed?.rows[0]?.latest_review?.severity_counts?.may_fix).toBe(3);
    expect(parsed?.rows[1]?.latest_review?.verdict).toBe("blocked");
    expect(parsed?.rows[1]?.latest_review?.round ?? null).toBeNull();
    expect(parsed?.rows[1]?.latest_review?.severity_counts ?? null).toBeNull();
    expect(parsed?.rows[2]?.latest_review?.severity_counts?.must_fix ?? null).toBeNull();
  });

  test("wire-shaped list rows from the store producer render populated Round and severity cells", async () => {
    // Wire shape emitted by listPullRequests latest_review_json + pullRequestWireColumns.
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
        severity_counts: { "must-fix": 2, "should-fix": 1, "may-fix": 3, nit: 1 },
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
      const severity = rowEl?.querySelector('[data-slot="queue-severity"]');
      expect(severity).not.toBeNull();
      expect([...severity!.children].map((el) => el.textContent)).toEqual([
        "must 2",
        "should 1",
        "nit 1",
      ]);
    } finally {
      await unmount();
    }
  });
});
