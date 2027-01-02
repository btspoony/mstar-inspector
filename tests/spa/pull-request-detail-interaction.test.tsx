import { describe, expect, jest, test } from "bun:test";
import { act, createElement, StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import { FAILURE_SUMMARIES } from "../../src/contracts/failure-codes";
import type { SpaBoot } from "../../src/spa/boot";
import { parseRecordPage } from "../../src/spa/pages/data";
import type { PendingUnknownSettlement, PullRequestFailure, PullRequestFinding } from "../../src/spa/pages/data";
import {
  currentDetailRead,
  PullRequestDetail,
  PullRequestDetailView,
  type DetailRead,
  type RecordSections,
} from "../../src/spa/pages/PullRequestDetail";
import { buildPrFixPrompt, findingSelectKey } from "../../src/spa/pages/pr-fix-prompt";
import { AppPullRequestsTab } from "../../src/spa/pages/AppPullRequestsTab";
import type { AppDetailSearch } from "../../src/spa/pages/data";
import { cachedApiJson } from "../../src/spa/query-cache";
import { installDom } from "./dom";
import {
  DETAIL,
  FAILURES,
  REVIEWS,
  detailFetch,
  jsonResponse,
  mountDetailView,
  mountTabAcrossTargets,
  mountView,
  page,
  press,
  quotaRefusalFailure,
  QUOTA_BOT_REFUSAL_REASON,
  recordsOf,
  scene,
  type DetailScene,
} from "./pull-request-fixtures";

/** A row recorded before 0106: no code, no track id, rendered exactly as before. */
const historical = (row: Pick<PullRequestFailure, "stage" | "error" | "created_at">): PullRequestFailure => ({
  ...row,
  message: null,
  error_code: null,
  track_id: null,
  token_total: null,
  cost_usd: null,
  rp: null,
});

const failuresOnly = (failures: PullRequestFailure[] = FAILURES) =>
  scene({ findings: page([]), reviews: page([]), failures: page(failures) });

const SETTLEMENT: PendingUnknownSettlement = {
  attempt_id: "9f2c1d4e-aaaa-bbbb-cccc-000000000042",
  observation_code: "review.terminal.unknown",
  observation_message: "The review step ended without a classified result.",
  observation_cause: "crash",
  launched_at_ms: Date.UTC(2099, 0, 2, 3, 0, 0),
  deadline_ms: Date.UTC(2099, 0, 2, 3, 4, 5),
  settling_ms: Date.UTC(2099, 0, 2, 3, 4, 5),
  settle_ms: 900_000,
  settle_degraded: false,
  settlement_eligible_at_ms: Date.UTC(2099, 0, 2, 3, 19, 5),
  capacity_held: true,
  inflight_expires_at: "2099-01-02 03:19:05",
};
/** The eligible instant as the surface states it: the UTC stamp plus the marker. */
const ELIGIBLE_UTC = "2099-01-02 03:19:05 UTC";

/**
 * The failures route's answer plus the pending rows a `DetailScene` cannot
 * state — the one field the shared stub does not model (`pending` rides only
 * on that route's response).
 */
const withPending = (sceneValue: DetailScene, pending: PendingUnknownSettlement[]) => {
  const stub = detailFetch(() => sceneValue);
  return (async (input: RequestInfo | URL) => {
    const response = await stub.fetch(input);
    if (!String(input).includes("/failures?")) return response;
    const body = (await response.json()) as Record<string, unknown>;
    return jsonResponse({ ...body, pending });
  }) as unknown as typeof fetch;
};

describe("pull requests detail read derivation (pure)", () => {
  test("a read stamped for another pr derives to not-yet-loaded, whatever its kind", () => {
    const okA: DetailRead = { pr: "acme/web/1", kind: "ok", data: DETAIL };
    const errorA: DetailRead = { pr: "acme/web/1", kind: "error" };
    const loadingA: DetailRead = { pr: "acme/web/1", kind: "loading" };
    expect(currentDetailRead(okA, "acme/web/2")).toBeNull();
    expect(currentDetailRead(errorA, "acme/web/2")).toBeNull();
    expect(currentDetailRead(loadingA, "acme/web/2")).toBeNull();
    expect(currentDetailRead(okA, "acme/web/1")).toEqual(okA);
    expect(currentDetailRead(errorA, "acme/web/1")).toEqual(errorA);
    expect(currentDetailRead(null, "acme/web/1")).toBeNull();
  });
});

describe("detail fetch stub (pure)", () => {
  test("an unhandled read fails the caller and names the URL", async () => {
    const stub = detailFetch(() => scene());
    await expect(stub.fetch("/dashboard/api/targets/1/pull-requests")).rejects.toThrow(
      "detailFetch: unhandled URL /dashboard/api/targets/1/pull-requests",
    );
  });
});

describe("pull request detail (mounted)", () => {
  test("line tabs default to Findings, switch to Reviews on click, and sit with rerun + copy in the actionbar", async () => {
    const { container, win, unmount } = await mountDetailView(scene());
    try {
      const bar = container.querySelector('[data-slot="pr-detail-actionbar"]')!;
      expect(bar.querySelector('[data-slot="pr-rerun-action"]')).not.toBeNull();
      expect(bar.querySelector('[data-slot="copy-fix-prompt"]')).not.toBeNull();

      const tablist = container.querySelector('[role="tablist"]')!;
      expect(tablist.getAttribute("data-variant")).toBe("line");
      const tabs = [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
      expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);
      expect(container.querySelector('[data-slot="severity-group"]')).not.toBeNull();

      await press(win, tabs[1]);
      expect(container.querySelectorAll<HTMLElement>('[role="tab"]')[1]!.getAttribute("aria-selected")).toBe("true");
      expect(tablist.getAttribute("data-variant")).toBe("line");
    } finally {
      await unmount();
    }
  });
  /**
   * The head answers one microtask turn AFTER a section's completion chain has
   * run (settled marker set, in-flight key cleared) but BEFORE React commits
   * the queued section state. The family dedupe must read the completion
   * itself, not the committed render.
   */
  async function mountPreCommitOrdering(strict: boolean) {
    const sceneValue = scene({ findings: page([]), reviews: page(REVIEWS), failures: page([]) });
    const base = detailFetch(() => sceneValue);
    // Each head call needs its own body (StrictMode mounts the effect twice),
    // so the gate hands every waiter a fresh response once released.
    let headInput: RequestInfo | URL | null = null;
    let headSettled = false;
    const headWaiters: Array<(response: Response) => void> = [];
    const headResponse = async (): Promise<Response> =>
      await base.fetch(headInput as RequestInfo | URL);
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (/\/pull-requests\/[^/]+\/[^/]+\/\d+$/.test(url.pathname)) {
        headInput ??= input;
        if (headSettled) return await headResponse();
        return new Promise<Response>((resolve) => headWaiters.push(resolve));
      }
      const response = await base.fetch(input, init);
      if (!/\/(findings|reviews|failures)\?/.test(String(input))) return response;
      return {
        ok: response.ok,
        status: response.status,
        type: response.type,
        headers: response.headers,
        json: async () => {
          const data = await response.json();
          // Two microtask hops land the head callback after the section's
          // `.then`/`.finally` bookkeeping and before any render commit.
          queueMicrotask(() =>
            queueMicrotask(() => {
              if (headWaiters.length === 0) return;
              headSettled = true;
              void headResponse().then((fresh) => {
                for (const resolve of headWaiters.splice(0)) resolve(fresh.clone());
              });
            }),
          );
          return data;
        },
      } as unknown as Response;
    }) as typeof globalThis.fetch;
    return mountDetailView(
      sceneValue,
      strict ? (view) => createElement(StrictMode, null, view) : undefined,
      { fetch: fetchImpl },
    );
  }

  for (const strict of [false, true]) {
    test(`a family completed before the head callback is fetched once (${strict ? "StrictMode" : "non-StrictMode"})`, async () => {
      const { container, fetches, unmount } = await mountPreCommitOrdering(strict);
      try {
        expect(fetches.filter((url) => url.includes("/reviews?")).length).toBe(1);
        expect(fetches.filter((url) => url.includes("/failures?")).length).toBe(1);
        expect(container.textContent ?? "").toContain(
          t("en", "pullRequests.reviewRound", { round: 2 }),
        );
      } finally {
        await unmount();
      }
    });
  }

  test("a default family that already landed is not requested again when the head arrives", async () => {
    const sceneValue = scene({ findings: page([]), reviews: page(REVIEWS), failures: page([]) });
    const base = detailFetch(() => sceneValue);
    let releaseHead: () => void = () => {};
    const headHeld = new Promise<void>((resolve) => {
      releaseHead = resolve;
    });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (/\/pull-requests\/[^/]+\/[^/]+\/\d+$/.test(url.pathname)) await headHeld;
      return base.fetch(input, init);
    }) as typeof globalThis.fetch;
    const { container, fetches, unmount } = await mountDetailView(sceneValue, undefined, { fetch: fetchImpl });
    try {
      // The speculative families answered while the head is still pending.
      const sectionReads = (section: string) =>
        fetches.filter((url) => url.includes(`/${section}?`)).length;
      expect(sectionReads("reviews")).toBe(1);
      expect(sectionReads("failures")).toBe(1);

      releaseHead();
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});

      // The head selects reviews (no findings, no failures): already fetched.
      expect(sectionReads("reviews")).toBe(1);
      expect(sectionReads("failures")).toBe(1);
      expect(container.textContent ?? "").toContain(t("en", "pullRequests.reviewRound", { round: 2 }));
    } finally {
      await unmount();
    }
  });

  test("each family trigger answers to its announced name, separator included", async () => {
    const { container, win, unmount } = await mountDetailView(scene());
    try {
      const byRoleName = (name: string) =>
        [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find(
          (tab) => (tab.getAttribute("aria-label") ?? tab.textContent) === name,
        );
      expect(byRoleName(t("en", "pullRequests.findings"))).toBeUndefined();
      const reviews = byRoleName(`${t("en", "pullRequests.reviews")} (2)`);
      expect(reviews).toBeDefined();
      await press(win, reviews);
      expect(reviews?.getAttribute("aria-selected")).toBe("true");
    } finally {
      await unmount();
    }
  });

  test("the family switch and a fold toggle act on the live tree", async () => {
    const { container, win, unmount } = await mountDetailView(scene());
    try {
      const tabs = () => [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
      const panels = () => [...container.querySelectorAll<HTMLElement>('[role="tabpanel"]')];
      const selected = () => tabs().map((tab) => tab.getAttribute("aria-selected") === "true");
      const visible = () => panels().map((panel) => panel.hidden === false);
      expect(selected()).toEqual([true, false, false]);
      expect(visible()).toEqual([true, false, false]);

      await press(win, tabs()[1]);
      expect(selected()).toEqual([false, true, false]);
      expect(visible()).toEqual([false, true, false]);

      await press(win, tabs()[0]);
      expect(selected()).toEqual([true, false, false]);
      expect(visible()).toEqual([true, false, false]);

      const controls = () => [...container.querySelectorAll<HTMLElement>("button[aria-expanded][aria-controls]")];
      const bodyOf = (control: HTMLElement | undefined) =>
        control === undefined
          ? null
          : container.querySelector<HTMLElement>(`#${control.getAttribute("aria-controls") ?? ""}`);
      expect(controls()[1]?.getAttribute("aria-expanded")).toBe("false");
      expect(bodyOf(controls()[1])?.hidden).toBe(true);
      await press(win, controls()[1]);
      expect(controls()[1]?.getAttribute("aria-expanded")).toBe("true");
      expect(bodyOf(controls()[1])?.hidden).toBe(false);
    } finally {
      await unmount();
    }
  });

  test("selecting a family renders its page; returning to it re-renders without a refetch storm", async () => {
    const { container, win, fetches, unmount } = await mountDetailView(scene());
    try {
      const tabs = () => [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
      const text = () => container.textContent ?? "";
      expect(text()).toContain("Use a parameterized query");
      const afterLanding = fetches.length;

      await press(win, tabs()[1]);
      expect(text()).toContain(t("en", "pullRequests.reviewRound", { round: 2 }));

      await press(win, tabs()[0]);
      expect(text()).toContain("Use a parameterized query");
      await press(win, tabs()[1]);
      expect(text()).toContain(t("en", "pullRequests.reviewRound", { round: 2 }));
      expect(fetches.length - afterLanding).toBeLessThanOrEqual(2);
    } finally {
      await unmount();
    }
  });

  test("next and prev move the section offset and swap the page", async () => {
    const corpus: PullRequestFinding[] = Array.from({ length: 25 }, (_, index) => ({
      finding_id: `f-${index}`,
      severity: "must-fix",
      title: `Finding ${String(index).padStart(2, "0")}`,
      file_path: "",
      line: null,
      body: "",
      review_round: null,
    }));
    const { container, win, fetches, unmount } = await mountDetailView(scene({ findings: page(corpus) }));
    try {
      // The convergence matrix lists every finding; the tab rows assert its own page window.
      const text = () =>
        [...container.querySelectorAll('[data-slot="finding"]')]
          .map((row) => row.textContent ?? "")
          .join(" ");
      const pagerButton = (label: string) =>
        [...container.querySelectorAll<HTMLButtonElement>('[data-slot="long-list-nav"] button')].find(
          (button) => button.textContent === label,
        );
      const statusText = () =>
        container.querySelector('[data-slot="long-list-status"]')?.textContent ?? "";
      expect(text()).toContain("Finding 00");
      expect(text()).not.toContain("Finding 10");
      expect(statusText()).toBe(t("en", "common.longList.range", { from: 1, to: 10, total: 25 }));
      expect(pagerButton(t("en", "common.longList.previous"))?.disabled).toBe(true);

      await press(win, pagerButton(t("en", "common.longList.next")));
      const findingsReads = fetches.filter(
        (url) => url.includes("/findings?") && url.includes("limit=10"),
      );
      expect(findingsReads).toHaveLength(2);
      expect(findingsReads.at(-1)).toContain("offset=10");
      expect(text()).toContain("Finding 10");
      expect(text()).not.toContain("Finding 00");
      expect(statusText()).toBe(t("en", "common.longList.range", { from: 11, to: 20, total: 25 }));

      await press(win, pagerButton(t("en", "common.longList.previous")));
      expect(text()).toContain("Finding 00");
      expect(statusText()).toBe(t("en", "common.longList.range", { from: 1, to: 10, total: 25 }));
    } finally {
      await unmount();
    }
  });

  test("the pager strides on the limit the server applied, not on the size it asked for", async () => {
    const corpus: PullRequestFinding[] = Array.from({ length: 7 }, (_, index) => ({
      finding_id: `f-${index}`,
      severity: "must-fix",
      title: `Finding ${String(index).padStart(2, "0")}`,
      file_path: "",
      line: null,
      body: "",
      review_round: null,
    }));
    const { container, win, fetches, unmount } = await mountDetailView(
      scene({ findings: { ...page(corpus), limit: 3 } }),
    );
    try {
      expect(container.textContent ?? "").toContain("Finding 00");
      expect(container.textContent ?? "").not.toContain("Finding 03");

      const next = [...container.querySelectorAll<HTMLButtonElement>('[data-slot="long-list-nav"] button')].find(
        (button) => button.textContent === t("en", "common.longList.next"),
      );
      await press(win, next);
      expect(fetches.at(-1)).toContain("offset=3");
      expect(container.textContent ?? "").toContain("Finding 03");
    } finally {
      await unmount();
    }
  });

  test("a stale overrange page falls back to the valid last page and announces its actual rows", async () => {
    const corpus: PullRequestFinding[] = Array.from({ length: 25 }, (_, index) => ({
      finding_id: `f-${index}`,
      severity: "must-fix",
      title: `Finding ${String(index).padStart(2, "0")}`,
      file_path: "",
      line: null,
      body: "",
      review_round: null,
    }));
    const sceneValue = scene({ findings: page(corpus) });
    const base = detailFetch(() => sceneValue);
    let shrink = false;
    const offsets: number[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.endsWith("/findings")) {
        const offset = Number(url.searchParams.get("offset") ?? "0");
        // Ignore the matrix's convergence read (limit=50): this test tracks the tab pager.
        if (url.searchParams.get("limit") !== "50") offsets.push(offset);
        return jsonResponse({
          items: corpus.slice(offset, offset + 10),
          total: shrink ? 20 : corpus.length,
          limit: 10,
        });
      }
      return base.fetch(input, init);
    }) as unknown as typeof fetch;
    const { container, win, unmount } = await mountDetailView(sceneValue, undefined, {
      fetch: fetchImpl,
    });
    try {
      const pagerButton = (label: string) =>
        [...container.querySelectorAll<HTMLButtonElement>('[data-slot="long-list-nav"] button')].find(
          (button) => button.textContent === label,
        );
      const statusText = () =>
        container.querySelector('[data-slot="long-list-status"]')?.textContent ?? "";
      const pageText = () =>
        container.querySelector('[data-slot="long-list-page"]')?.textContent ?? "";

      await press(win, pagerButton(t("en", "common.longList.next")));
      expect(offsets).toEqual([0, 10]);
      expect(statusText()).toBe(
        t("en", "common.longList.range", { from: 11, to: 20, total: 25 }),
      );

      shrink = true;
      await press(win, pagerButton(t("en", "common.longList.next")));
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(offsets).toEqual([0, 10, 20, 10]);
      expect(pageText()).toBe(t("en", "common.longList.page", { page: 2, pageCount: 2 }));
      expect(statusText()).toBe(
        t("en", "common.longList.range", { from: 11, to: 20, total: 20 }),
      );
      expect(container.querySelectorAll('[data-slot="finding"]')).toHaveLength(10);
      expect(container.textContent ?? "").toContain("Finding 10");
      expect(container.textContent ?? "").toContain("Finding 19");
      expect(container.textContent ?? "").not.toContain("Finding 20");
      expect(pagerButton(t("en", "common.longList.previous"))?.disabled).toBe(false);
      expect(pagerButton(t("en", "common.longList.next"))?.disabled).toBe(true);
    } finally {
      await unmount();
    }
  });

  test("a pager press commits only with its page: no skipped page, no range that outruns the rows", async () => {
    const corpus: PullRequestFinding[] = Array.from({ length: 25 }, (_, index) => ({
      finding_id: `f-${index}`,
      severity: "must-fix",
      title: `Finding ${String(index).padStart(2, "0")}`,
      file_path: "",
      line: null,
      body: "",
      review_round: null,
    }));
    const holds = ["offset=10", "offset=20"];
    const pending: Array<{ offset: string; resolve: (response: Response) => void }> = [];
    const settle = (offset: string) => {
      const gate = pending.find((candidate) => candidate.offset === offset);
      if (gate === undefined) throw new Error(`no held read for ${offset}`);
      pending.splice(pending.indexOf(gate), 1);
      const from = Number(offset.replace("offset=", ""));
      gate.resolve(jsonResponse({ items: corpus.slice(from, from + 10), total: corpus.length }));
    };
    const heldFetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      const offset = `offset=${url.searchParams.get("offset") ?? "0"}`;
      if (url.pathname.endsWith("/findings") && holds.includes(offset)) {
        return await new Promise<Response>((resolve) => pending.push({ offset, resolve }));
      }
      if (url.pathname.endsWith("/findings")) {
        const from = Number(offset.replace("offset=", ""));
        return jsonResponse({ items: corpus.slice(from, from + 10), total: corpus.length });
      }
      return jsonResponse(scene({ findings: page(corpus) }).detail);
    }) as unknown as typeof fetch;

    const { container, win, fetches, unmount } = await mountDetailView(
      scene({ findings: page(corpus) }),
      undefined,
      { fetch: heldFetch },
    );
    try {
      const pagerButton = (label: string) =>
        [...container.querySelectorAll<HTMLButtonElement>('[data-slot="long-list-nav"] button')].find(
          (button) => button.textContent === label,
        );
      const statusText = () =>
        container.querySelector('[data-slot="long-list-status"]')?.textContent ?? "";
      const pageText = () =>
        container.querySelector('[data-slot="long-list-page"]')?.textContent ?? "";
      const severityControl = () => container.querySelector<HTMLButtonElement>('[role="combobox"]');
      const findingsReads = () =>
        fetches.filter((url) => url.includes("/findings?") && url.includes("limit=10"));
      const renderedRange = () => {
        const numbers = [...container.querySelectorAll<HTMLElement>('[data-slot="finding"]')].map((row) =>
          Number(/Finding (\d\d)/.exec(row.textContent ?? "")?.[1] ?? Number.NaN),
        );
        return t("en", "common.longList.range", {
          from: (numbers[0] ?? 0) + 1,
          to: (numbers.at(-1) ?? 0) + 1,
          total: corpus.length,
        });
      };

      expect(statusText()).toBe(renderedRange());
      expect(pagerButton(t("en", "common.longList.next"))?.disabled).toBe(false);

      await press(win, pagerButton(t("en", "common.longList.next")));
      expect(pending.map((gate) => gate.offset)).toEqual(["offset=10"]);
      expect(statusText()).toBe(t("en", "common.loading"));
      expect(pageText()).toBe(t("en", "common.longList.page", { page: 1, pageCount: 3 }));
      expect(pagerButton(t("en", "common.longList.next"))?.disabled).toBe(true);
      expect(pagerButton(t("en", "common.longList.previous"))?.disabled).toBe(true);
      expect(severityControl()?.disabled).toBe(true);

      await press(win, pagerButton(t("en", "common.longList.next")));
      expect(findingsReads()).toHaveLength(2);

      await act(async () => settle("offset=10"));
      expect(statusText()).toBe(renderedRange());
      expect(statusText()).toBe(t("en", "common.longList.range", { from: 11, to: 20, total: 25 }));
      expect(severityControl()?.disabled).toBe(false);
      expect(pagerButton(t("en", "common.longList.previous"))?.disabled).toBe(false);

      await press(win, pagerButton(t("en", "common.longList.next")));
      expect(pending.map((gate) => gate.offset)).toEqual(["offset=20"]);
      expect(statusText()).toBe(t("en", "common.loading"));
      expect(pageText()).toBe(t("en", "common.longList.page", { page: 2, pageCount: 3 }));
      await act(async () => settle("offset=20"));
      expect(statusText()).toBe(renderedRange());
      expect(statusText()).toBe(t("en", "common.longList.range", { from: 21, to: 25, total: 25 }));
      expect(pagerButton(t("en", "common.longList.next"))?.disabled).toBe(true);
    } finally {
      await unmount();
    }
  });

  test("paging the reviews list never rewrites the headline verdict or its attribution", async () => {
    const corpus = Array.from({ length: 12 }, (_, index) => ({
      verdict: index === 0 ? "ship it" : "blocked",
      model: `model-${String(index).padStart(2, "0")}`,
      provider: "openrouter",
      reviewed_at: `2026-11-01 ${String(12 - index).padStart(2, "0")}:00:00`,
      head_sha: `sha${index}`,
      round: 12 - index,
      duration_ms: null,
      severity_counts: {},
    }));
    const { verdict, model, provider, reviewed_at, head_sha } = corpus[0]!;
    const newest = { verdict, model, provider, reviewed_at, head_sha };
    const { container, win, unmount } = await mountDetailView(
      scene({ reviews: page(corpus) }, {}, newest),
    );
    try {
      const read = () => ({
        verdict: container.querySelector('[data-slot="decision-brief"] [data-slot="status-badge"]')?.textContent ?? "",
      });
      expect(read().verdict).toBe(t("en", "pullRequests.verdictShipIt"));

      await press(win, container.querySelectorAll<HTMLElement>('[role="tab"]')[1]);
      const reviewMetas = () =>
        [...container.querySelectorAll('[data-slot="review-meta"]')].map((node) => node.textContent ?? "");
      expect(reviewMetas()[0]).toContain("model-00");
      const pagerButton = (label: string) =>
        [...container.querySelectorAll<HTMLButtonElement>('[data-slot="long-list-nav"] button')].find(
          (button) => button.textContent === label,
        );
      expect(pagerButton(t("en", "common.longList.next"))?.disabled).toBe(false);
      await press(win, pagerButton(t("en", "common.longList.next")));

      expect(
        [...container.querySelectorAll('[data-slot="review-round"]')].map((chip) => chip.textContent),
      ).toEqual([
        t("en", "pullRequests.reviewRound", { round: 2 }),
        t("en", "pullRequests.reviewRound", { round: 1 }),
      ]);
      expect(read()).toEqual({
        verdict: t("en", "pullRequests.verdictShipIt"),
      });
      expect(reviewMetas().join(" ")).toContain("model-10");
      expect(reviewMetas().join(" ")).toContain("model-11");
    } finally {
      await unmount();
    }
  });

  test("Reviews and Failures tabs hold history and failures with no aside rail", async () => {
    const corpus = Array.from({ length: 12 }, (_, index) => ({
      verdict: "ship it",
      model: `model-${String(index).padStart(2, "0")}`,
      provider: "",
      reviewed_at: `2026-11-01 ${String(12 - index).padStart(2, "0")}:00:00`,
      head_sha: `sha${index}`,
      round: 12 - index,
      duration_ms: null,
      severity_counts: {},
    }));
    const failure = historical({ stage: "sandbox", error: "exit 1", created_at: "2026-11-02 00:00:00" });
    const { container, win, unmount } = await mountDetailView(
      scene({ reviews: page(corpus), failures: page([failure]) }),
    );
    try {
      const tabs = () => [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
      expect(tabs()[0]?.getAttribute("aria-selected")).toBe("true");
      expect(container.querySelector("aside")).toBeNull();

      await press(win, tabs()[1]);
      expect(container.textContent).toContain("model-00");
      const pagerButton = (label: string) =>
        [...container.querySelectorAll<HTMLButtonElement>('[data-slot="long-list-nav"] button')].find(
          (button) => button.textContent === label,
        );
      await press(win, pagerButton(t("en", "common.longList.next")));
      expect(container.textContent).toContain("model-10");

      await press(win, tabs()[2]);
      expect(container.querySelectorAll('[data-slot="failure-stage"]').length).toBeGreaterThan(0);
      expect(container.textContent).toContain("sandbox");
    } finally {
      await unmount();
    }
  });

  test("the severity filter reloads findings from the first page", async () => {
    const corpus: PullRequestFinding[] = [
      ...Array.from({ length: 12 }, (_, index) => ({
        finding_id: `m-${index}`,
        severity: "must-fix",
        title: `Must ${index}`,
        file_path: "",
        line: null,
        body: "",
        review_round: null,
      })),
      { finding_id: "n-1", severity: "nit", title: "Nit 1", file_path: "", line: null, body: "", review_round: null },
    ];
    const { container, win, fetches, unmount } = await mountDetailView(scene({ findings: page(corpus) }));
    try {
      const pagerButton = (label: string) =>
        [...container.querySelectorAll<HTMLButtonElement>('[data-slot="long-list-nav"] button')].find(
          (button) => button.textContent === label,
        );
      expect(container.textContent ?? "").not.toContain("Nit 1");
      await press(win, pagerButton(t("en", "common.longList.next")));
      expect(fetches.at(-1)).toContain("offset=10");
      expect(container.textContent ?? "").toContain("Nit 1");

      await press(win, container.querySelector('[role="combobox"]'));
      const option = [...win.document.querySelectorAll('[role="option"]')].find(
        (row) => row.textContent === t("en", "pullRequests.severityMustFix"),
      );
      expect(option).toBeDefined();
      await press(win, option as unknown as Element);
      const last = fetches.at(-1) ?? "";
      expect(last).toContain("offset=0");
      expect(last).toContain("severity=must-fix");
      expect(container.textContent ?? "").not.toContain("Nit 1");
      expect(container.textContent ?? "").toContain("Must 0");
      expect(container.querySelector('[data-slot="long-list-status"]')?.textContent).toBe(
        t("en", "common.longList.range", { from: 1, to: 10, total: 12 }),
      );

      await press(win, container.querySelector('[role="combobox"]'));
      const allOption = [...win.document.querySelectorAll('[role="option"]')].find(
        (row) => row.textContent === t("en", "pullRequests.filterAll"),
      );
      expect(allOption).toBeDefined();
      await press(win, allOption as unknown as Element);
      const reset = fetches.at(-1) ?? "";
      expect(reset).toContain("offset=0");
      expect(reset).not.toContain("severity=");
      expect(container.textContent ?? "").toContain("Must 0");
      expect(container.textContent ?? "").toContain(
        t("en", "common.longList.range", { from: 1, to: 10, total: 13 }),
      );
    } finally {
      await unmount();
    }
  });

  test("the catch-all bucket is selectable and reads the route's unclassified filter", async () => {
    const corpus: PullRequestFinding[] = [
      { finding_id: "m-1", severity: "must-fix", title: "Must 1", file_path: "", line: null, body: "", review_round: null },
      { finding_id: "x-1", severity: "blocker", title: "Blocker 1", file_path: "", line: null, body: "", review_round: null },
      { finding_id: "x-2", severity: "critical", title: "Critical 1", file_path: "", line: null, body: "", review_round: null },
    ];
    const { container, win, fetches, unmount } = await mountDetailView(scene({ findings: page(corpus) }));
    const listedText = () =>
      [...container.querySelectorAll('[data-slot="finding"]')]
        .map((row) => row.textContent ?? "")
        .join(" ");
    try {
      expect(listedText()).toContain("Blocker 1");
      expect(listedText()).toContain("Critical 1");

      await press(win, container.querySelector('[role="combobox"]'));
      const option = [...win.document.querySelectorAll('[role="option"]')].find(
        (row) => row.textContent === t("en", "pullRequests.severityOther"),
      );
      expect(option).toBeDefined();
      await press(win, option as unknown as Element);
      const last = fetches.at(-1) ?? "";
      expect(last).toContain("offset=0");
      expect(last).toContain("unclassified=1");
      expect(last).not.toContain("severity=");
      expect(listedText()).toContain("Blocker 1");
      expect(listedText()).toContain("Critical 1");
      expect(listedText()).not.toContain("Must 1");
    } finally {
      await unmount();
    }
  });

  test("convergence keeps every row when two findings share a payload finding_id", async () => {
    const corpus: PullRequestFinding[] = [
      {
        finding_id: "dup-1",
        severity: "must-fix",
        title: "Duplicate alpha",
        file_path: "",
        line: null,
        body: "",
        review_round: 1,
      },
      {
        finding_id: "dup-1",
        severity: "must-fix",
        title: "Duplicate beta",
        file_path: "",
        line: null,
        body: "",
        review_round: 1,
      },
      ...Array.from({ length: 10 }, (_, index) => ({
        finding_id: `nit-${index}`,
        severity: "nit",
        title: `Nit ${index}`,
        file_path: "",
        line: null,
        body: "",
        review_round: null,
      })),
    ];
    const { container, unmount } = await mountDetailView(scene({ findings: page(corpus) }));
    try {
      const matrix = container.querySelector('[data-slot="round-convergence-matrix"]');
      expect(matrix).not.toBeNull();
      const text = matrix!.textContent ?? "";
      expect(text).toContain("Duplicate alpha");
      expect(text).toContain("Duplicate beta");
      expect(text).toContain(t("en", "pullRequests.convergenceResolved", { resolved: 0, total: 2 }));
    } finally {
      await unmount();
    }
  });

  test("convergence keeps paging when a page yields fewer than fifty parsed rows", async () => {
    const wireFinding = (id: string, title: string, severity = "must-fix") => ({
      finding_id: id,
      severity,
      title,
      file_path: "",
      line: null,
      body: "",
      review_round: 1,
    });
    const chunk = (pageIndex: number, anchor?: string) => [
      ...(anchor === undefined ? [] : [wireFinding(`anchor-${pageIndex}`, anchor)]),
      ...Array.from({ length: anchor === undefined ? 40 : 39 }, (_, index) =>
        wireFinding(`p${pageIndex}-${index}`, `Page ${pageIndex} row ${index}`, "nit"),
      ),
    ];
    const sceneValue = scene({ findings: page([], 120) }, {}, undefined, 2);
    const base = detailFetch(() => sceneValue);
    const convergenceOffsets: number[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.endsWith("/findings") && url.searchParams.get("limit") === "50") {
        const offset = Number(url.searchParams.get("offset") ?? "0");
        convergenceOffsets.push(offset);
        const items =
          offset === 0
            ? chunk(0)
            : offset === 50
              ? chunk(1, "Second page anchor")
              : chunk(2, "Third page anchor");
        return jsonResponse({ items, total: 120, limit: 50 });
      }
      return base.fetch(input, init);
    }) as unknown as typeof fetch;
    const { container, unmount } = await mountDetailView(sceneValue, undefined, { fetch: fetchImpl });
    try {
      expect(convergenceOffsets).toEqual([0, 50, 100]);
      const matrix = container.querySelector('[data-slot="round-convergence-matrix"]');
      expect(matrix).not.toBeNull();
      expect(matrix!.textContent ?? "").toContain("Second page anchor");
      expect(matrix!.textContent ?? "").toContain("Third page anchor");
    } finally {
      await unmount();
    }
  });

  test("a failed convergence fetch shows the unavailable notice and retry re-fetches", async () => {
    const corpus: PullRequestFinding[] = Array.from({ length: 12 }, (_, index) => ({
      finding_id: `c-${index}`,
      severity: "must-fix",
      title: `Failure corpus ${index}`,
      file_path: "",
      line: null,
      body: "",
      review_round: 1,
    }));
    const sceneValue = scene({ findings: page(corpus) });
    const base = detailFetch(() => sceneValue);
    let failConvergence = true;
    let convergenceRequests = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.endsWith("/findings") && url.searchParams.get("limit") === "50") {
        convergenceRequests += 1;
        if (failConvergence) return jsonResponse({ error: "boom" }, 500);
      }
      return base.fetch(input, init);
    }) as unknown as typeof fetch;
    const { container, win, unmount } = await mountDetailView(sceneValue, undefined, { fetch: fetchImpl });
    try {
      expect(convergenceRequests).toBe(1);
      expect(container.querySelector('[data-slot="round-convergence-matrix"]')).toBeNull();
      const notice = container.querySelector('[data-slot="convergence-unavailable"]');
      expect(notice).not.toBeNull();
      expect(notice!.textContent ?? "").toContain(t("en", "common.loadFailed"));

      failConvergence = false;
      await press(win, notice!.querySelector('[data-slot="convergence-retry"]'));
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
      expect(convergenceRequests).toBe(2);
      expect(container.querySelector('[data-slot="convergence-unavailable"]')).toBeNull();
      const matrix = container.querySelector('[data-slot="round-convergence-matrix"]');
      expect(matrix).not.toBeNull();
      expect(matrix!.textContent ?? "").toContain("Failure corpus 11");
    } finally {
      await unmount();
    }
  });

  test("convergence skips a zero-finding PR and reuses a complete unfiltered first page", async () => {
    const zero = scene({ findings: page([]), reviews: page(REVIEWS), failures: page([]) });
    const zeroMounted = await mountDetailView(zero);
    try {
      const zeroFindingsReads = zeroMounted.fetches.filter((url) => url.includes("/findings?"));
      expect(zeroFindingsReads).toHaveLength(1);
      expect(zeroFindingsReads[0]).toContain("limit=10");
      expect(zeroFindingsReads.some((url) => url.includes("limit=50"))).toBe(false);
      expect(zeroMounted.container.querySelector('[data-slot="round-convergence-matrix"]')).toBeNull();
      expect(zeroMounted.container.querySelector('[data-slot="convergence-unavailable"]')).toBeNull();
    } finally {
      await zeroMounted.unmount();
    }

    const complete = await mountDetailView(scene());
    try {
      const findingsReads = complete.fetches.filter((url) => url.includes("/findings?"));
      expect(findingsReads).toHaveLength(1);
      expect(findingsReads[0]).toContain("limit=10");
      expect(findingsReads.some((url) => url.includes("limit=50"))).toBe(false);
      const matrix = complete.container.querySelector('[data-slot="round-convergence-matrix"]');
      expect(matrix).not.toBeNull();
      expect(matrix!.textContent ?? "").toContain("Use a parameterized query");
    } finally {
      await complete.unmount();
    }
  });

  test("convergence renders resolved findings even when counts.findings is zero", async () => {
    const resolved: PullRequestFinding[] = [
      {
        finding_id: "resolved-1",
        severity: "must-fix",
        title: "Resolved first",
        file_path: "",
        line: null,
        body: "",
        review_round: 1,
        state: "addressed",
        last_seen_round: 2,
      },
      {
        finding_id: "resolved-2",
        severity: "should-fix",
        title: "Resolved second",
        file_path: "",
        line: null,
        body: "",
        review_round: 2,
        state: "dismissed",
        last_seen_round: 3,
      },
    ];
    const built = scene({ findings: page(resolved) });
    const sceneValue: DetailScene = {
      ...built,
      detail: { ...built.detail, counts: { ...built.detail.counts, findings: 0, must_fix: 0 } },
    };
    const { container, fetches, unmount } = await mountDetailView(sceneValue);
    try {
      const matrix = container.querySelector('[data-slot="round-convergence-matrix"]');
      expect(matrix).not.toBeNull();
      const text = matrix!.textContent ?? "";
      expect(text).toContain("Resolved first");
      expect(text).toContain("Resolved second");
      expect(text).toContain(t("en", "pullRequests.convergenceResolved", { resolved: 2, total: 2 }));
      expect(fetches.some((url) => url.includes("/findings?") && url.includes("limit=50"))).toBe(false);
    } finally {
      await unmount();
    }
  });

  test("two findings sharing a payload id fold independently", async () => {
    const duplicated: PullRequestFinding[] = [
      {
        finding_id: "f-1",
        severity: "must-fix",
        title: "First copy",
        file_path: "",
        line: null,
        body: "First body.",
        review_round: null,
      },
      {
        finding_id: "f-1",
        severity: "must-fix",
        title: "Second copy",
        file_path: "",
        line: null,
        body: "Second body.",
        review_round: null,
      },
    ];
    const { container, win, unmount } = await mountDetailView(scene({ findings: page(duplicated) }));
    try {
      const controls = () =>
        [...container.querySelectorAll<HTMLElement>('[data-slot="finding"] button[aria-controls]')];
      const bodyOf = (control: HTMLElement | undefined) =>
        control === undefined
          ? null
          : container.querySelector<HTMLElement>(`#${control.getAttribute("aria-controls") ?? ""}`);
      expect(controls().map((control) => control.getAttribute("aria-expanded"))).toEqual(["true", "true"]);
      expect(new Set(controls().map((control) => control.getAttribute("aria-controls"))).size).toBe(2);
      await press(win, controls()[1]);
      expect(controls().map((control) => control.getAttribute("aria-expanded"))).toEqual(["true", "false"]);
      expect(bodyOf(controls()[0])?.hidden).toBe(false);
      expect(bodyOf(controls()[1])?.hidden).toBe(true);
    } finally {
      await unmount();
    }
  });

  test("the copy action reports its outcome on the button and reverts", async () => {
    let writes = 0;
    jest.useFakeTimers();
    const { container, win, unmount } = await mountDetailView(failuresOnly());
    try {
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: () => {
            writes += 1;
            return writes === 1 ? Promise.resolve() : Promise.reject(new Error("denied"));
          },
        },
      });
      const copyButton = () => container.querySelector<HTMLElement>('[data-slot="copy-error"]');
      const liveRegionsRepeating = (label: string) =>
        [...container.querySelectorAll('[role="status"], [aria-live]')].filter((node) =>
          (node.textContent ?? "").includes(label),
        );
      const renders = (label: string) => (container.textContent ?? "").split(label).length - 1;
      expect(copyButton()?.textContent).toBe(t("en", "pullRequests.copyError"));

      await press(win, copyButton());
      expect(copyButton()?.textContent).toBe(t("en", "pullRequests.copyCopied"));
      expect(renders(t("en", "pullRequests.copyCopied"))).toBe(1);
      expect(liveRegionsRepeating(t("en", "pullRequests.copyCopied"))).toHaveLength(0);

      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      expect(copyButton()?.textContent).toBe(t("en", "pullRequests.copyError"));
      expect(renders(t("en", "pullRequests.copyCopied"))).toBe(0);

      await press(win, copyButton());
      expect(copyButton()?.textContent).toBe(t("en", "pullRequests.copyFailed"));
      expect(renders(t("en", "pullRequests.copyFailed"))).toBe(1);
      expect(liveRegionsRepeating(t("en", "pullRequests.copyFailed"))).toHaveLength(0);
    } finally {
      jest.useRealTimers();
      await unmount();
    }
  });

  test("copying a classified failure writes code, full track id and the full error", async () => {
    const classified = {
      stage: "runner" as const,
      error: `mechanism detail`,
      message: FAILURE_SUMMARIES["review.budget.runner_spent"],
      error_code: "review.budget.runner_spent",
      track_id: "9f2c1d4e-aaaa-bbbb-cccc-000000000001",
      created_at: "2026-11-02 00:00:00",
      token_total: null,
      cost_usd: null,
      rp: null,
    };
    const { container, win, unmount } = await mountDetailView(failuresOnly([classified]));
    try {
      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: (text: string) => {
            written.push(text);
            return Promise.resolve();
          },
        },
      });
      await press(win, container.querySelector('[data-slot="copy-error"]'));
      expect(written).toEqual([
        `review.budget.runner_spent\n${classified.track_id}\n${classified.error}`,
      ]);
    } finally {
      await unmount();
    }
  });

  test("a preempted failure shows the badge and figures only when token_total is present", async () => {
    const preempted = {
      stage: "runner",
      error: "preempted mechanism",
      message: FAILURE_SUMMARIES["review.superseded.preempted"],
      error_code: "review.superseded.preempted",
      track_id: "9f2c1d4e-aaaa-bbbb-cccc-000000000042",
      created_at: "2026-11-02 00:00:00",
      token_total: 150,
      cost_usd: 0.003,
      rp: 1200,
    };
    const withFigures = await mountDetailView(failuresOnly([preempted]));
    try {
      expect(
        withFigures.container.querySelector('[data-slot="failure-outcome"]')?.textContent,
      ).toBe(t("en", "pullRequests.failurePreempted"));
      expect(
        withFigures.container.querySelector('[data-slot="failure-usage"]')?.textContent,
      ).toBe(t("en", "pullRequests.failureUsage", {
        tokens: 150,
        cost: "0.0030",
        credits: "1.20 Credits",
      }));
    } finally {
      await withFigures.unmount();
    }

    const withoutFigures = await mountDetailView(
      failuresOnly([{ ...preempted, token_total: null, cost_usd: 0.003, rp: 1200 }]),
    );
    try {
      expect(
        withoutFigures.container.querySelector('[data-slot="failure-outcome"]')?.textContent,
      ).toBe(t("en", "pullRequests.failurePreempted"));
      expect(withoutFigures.container.querySelector('[data-slot="failure-usage"]')).toBeNull();
    } finally {
      await withoutFigures.unmount();
    }

    const missingSubValues = await mountDetailView(
      failuresOnly([{ ...preempted, token_total: 150, cost_usd: null, rp: null }]),
    );
    try {
      expect(
        missingSubValues.container.querySelector('[data-slot="failure-usage"]')?.textContent,
      ).toBe(t("en", "pullRequests.failureUsage", { tokens: 150, cost: "—", credits: "—" }));
    } finally {
      await missingSubValues.unmount();
    }
  });

  test("the failures family lists a pending unknown settlement with its eligible instant and attempt id", async () => {
    const sceneValue = failuresOnly();
    const { container, win, unmount } = await mountDetailView(sceneValue, undefined, {
      fetch: withPending(sceneValue, [SETTLEMENT]),
    });
    try {
      const utc = t("en", "pullRequests.pendingSettlementUtcLabel");
      const block = container.querySelector<HTMLElement>('[data-slot="pending-settlements"]');
      expect(block?.querySelector("h3")?.textContent).toBe(
        t("en", "pullRequests.pendingSettlementsTitle"),
      );
      expect(
        block?.querySelector('[data-slot="pending-settlements-cadence"]')?.textContent,
      ).toBe(t("en", "pullRequests.pendingSettlementsCadence"));
      expect(
        [
          ...container.querySelectorAll(
            '[data-slot="pending-settlements"], [data-slot="failure-scope"]',
          ),
        ].map((node) => node.getAttribute("data-slot")),
      ).toEqual(["pending-settlements", "failure-scope"]);
      const rows = [
        ...(block?.querySelectorAll<HTMLElement>('[data-slot="pending-settlement"]') ?? []),
      ];
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.querySelector('[data-slot="pending-settlement-hint"]')?.textContent).toBe(
        t("en", "pullRequests.pendingSettlementsHintHeld"),
      );
      expect(row.querySelector('[data-slot="pending-settlement-code"]')?.textContent).toBe(
        SETTLEMENT.observation_code,
      );
      expect(row.textContent ?? "").toContain(SETTLEMENT.observation_message);
      expect(row.querySelector('[data-slot="pending-settlement-attempt"]')?.textContent).toBe(
        SETTLEMENT.attempt_id,
      );
      expect(row.querySelector('[data-slot="pending-settlement-launched"]')?.textContent).toBe(
        `${t("en", "pullRequests.pendingSettlementLaunchedLabel")} 2099-01-02 03:00:00 ${utc}`,
      );
      expect(row.querySelector('[data-slot="pending-settlement-deadline"]')?.textContent).toBe(
        `${t("en", "pullRequests.pendingSettlementDeadlineLabel")} 2099-01-02 03:04:05 ${utc}`,
      );
      expect(row.querySelector('[data-slot="pending-settlement-eligible"]')?.textContent).toBe(
        t("en", "pullRequests.pendingSettlementEligibleAt", { time: ELIGIBLE_UTC }),
      );

      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: (text: string) => {
            written.push(text);
            return Promise.resolve();
          },
        },
      });
      await press(win, row.querySelector('[data-slot="copy-pending"]'));
      expect(written).toHaveLength(1);
      expect(written[0]).toContain(SETTLEMENT.attempt_id);
    } finally {
      await unmount();
    }
  });

  test("a pending unknown settlement whose capacity is not held says so", async () => {
    const unheld = {
      ...SETTLEMENT,
      attempt_id: "9f2c1d4e-aaaa-bbbb-cccc-000000000043",
      capacity_held: false,
      inflight_expires_at: null,
    };
    const held = { ...SETTLEMENT, attempt_id: "9f2c1d4e-aaaa-bbbb-cccc-000000000044" };
    const clockUnknown = {
      ...SETTLEMENT,
      attempt_id: "9f2c1d4e-aaaa-bbbb-cccc-000000000045",
      capacity_held: false,
      inflight_expires_at: null,
      settling_ms: null,
      deadline_ms: null,
      settlement_eligible_at_ms: null,
    };
    const clockUnknownHeld = {
      ...SETTLEMENT,
      attempt_id: "9f2c1d4e-aaaa-bbbb-cccc-000000000046",
      settling_ms: null,
      deadline_ms: null,
      settlement_eligible_at_ms: null,
    };
    const sceneValue = failuresOnly();
    const { container, unmount } = await mountDetailView(sceneValue, undefined, {
      fetch: withPending(sceneValue, [unheld, held, clockUnknown, clockUnknownHeld]),
    });
    try {
      const rowOf = (id: string) =>
        [
          ...container.querySelectorAll<HTMLElement>('[data-slot="pending-settlement"]'),
        ].find((row) => (row.textContent ?? "").includes(id));
      const unheldRow = rowOf(unheld.attempt_id);
      const heldRow = rowOf(held.attempt_id);
      const clockRow = rowOf(clockUnknown.attempt_id);
      const clockHeldRow = rowOf(clockUnknownHeld.attempt_id);
      expect(unheldRow).toBeDefined();
      expect(heldRow).toBeDefined();
      expect(clockRow).toBeDefined();
      expect(clockHeldRow).toBeDefined();

      expect(unheldRow?.querySelector('[data-slot="pending-settlement-hint"]')?.textContent).toBe(
        t("en", "pullRequests.pendingSettlementsHintUnheld"),
      );
      expect(heldRow?.querySelector('[data-slot="pending-settlement-hint"]')?.textContent).toBe(
        t("en", "pullRequests.pendingSettlementsHintHeld"),
      );
      expect(unheldRow?.textContent ?? "").not.toContain(
        t("en", "pullRequests.pendingSettlementsHintHeld"),
      );
      // Capacity is its own fact: both rows state the same eligibility.
      for (const row of [unheldRow, heldRow]) {
        expect(row?.querySelector('[data-slot="pending-settlement-eligible"]')?.textContent).toBe(
          t("en", "pullRequests.pendingSettlementEligibleAt", { time: ELIGIBLE_UTC }),
        );
      }

      for (const row of [clockRow, clockHeldRow]) {
        const eligibility =
          row?.querySelector('[data-slot="pending-settlement-eligible"]')?.textContent ?? "";
        expect(eligibility).toBe(t("en", "pullRequests.pendingSettlementClockUnknown"));
      }
    } finally {
      await unmount();
    }
  });

  test("an overdue pending settlement states eligibility and the cadence, never a settlement promise", async () => {
    const overdue = (id: string, held: boolean): PendingUnknownSettlement => ({
      ...SETTLEMENT,
      attempt_id: id,
      capacity_held: held,
      inflight_expires_at: held ? SETTLEMENT.inflight_expires_at : null,
      launched_at_ms: Date.UTC(2020, 0, 1, 0, 0, 0),
      deadline_ms: Date.UTC(2020, 0, 1, 0, 4, 5),
      settling_ms: Date.UTC(2020, 0, 1, 0, 4, 5),
      settlement_eligible_at_ms: Date.UTC(2020, 0, 1, 0, 19, 5),
    });
    const held = overdue("9f2c1d4e-aaaa-bbbb-cccc-000000000050", true);
    const unheld = overdue("9f2c1d4e-aaaa-bbbb-cccc-000000000051", false);
    const sceneValue = failuresOnly();
    const { container, unmount } = await mountDetailView(sceneValue, undefined, {
      fetch: withPending(sceneValue, [held, unheld]),
    });
    try {
      expect(
        container.querySelector('[data-slot="pending-settlements-cadence"]')?.textContent,
      ).toBe(t("en", "pullRequests.pendingSettlementsCadence"));
      const pastUtc = "2020-01-01 00:19:05 UTC";
      const rowOf = (id: string) =>
        [
          ...container.querySelectorAll<HTMLElement>('[data-slot="pending-settlement"]'),
        ].find((row) => (row.textContent ?? "").includes(id));
      const heldRow = rowOf(held.attempt_id);
      const unheldRow = rowOf(unheld.attempt_id);
      expect(heldRow?.querySelector('[data-slot="pending-settlement-hint"]')?.textContent).toBe(
        t("en", "pullRequests.pendingSettlementsHintHeld"),
      );
      expect(unheldRow?.querySelector('[data-slot="pending-settlement-hint"]')?.textContent).toBe(
        t("en", "pullRequests.pendingSettlementsHintUnheld"),
      );
      // Eligibility reads the same whether or not the slot is held.
      for (const row of [heldRow, unheldRow]) {
        expect(row?.querySelector('[data-slot="pending-settlement-eligible"]')?.textContent).toBe(
          t("en", "pullRequests.pendingSettlementEligibleSince", { time: pastUtc }),
        );
      }
    } finally {
      await unmount();
    }
  });

  test("a degraded settle window labels the eligibility instant as an estimate", async () => {
    const degraded = {
      ...SETTLEMENT,
      attempt_id: "9f2c1d4e-aaaa-bbbb-cccc-000000000052",
      settle_degraded: true,
    };
    const trusted = { ...SETTLEMENT, attempt_id: "9f2c1d4e-aaaa-bbbb-cccc-000000000053" };
    const sceneValue = failuresOnly();
    const { container, unmount } = await mountDetailView(sceneValue, undefined, {
      fetch: withPending(sceneValue, [degraded, trusted]),
    });
    try {
      const rowOf = (id: string) =>
        [
          ...container.querySelectorAll<HTMLElement>('[data-slot="pending-settlement"]'),
        ].find((row) => (row.textContent ?? "").includes(id));
      const degradedRow = rowOf(degraded.attempt_id);
      expect(
        degradedRow?.querySelector('[data-slot="pending-settlement-estimate"]')?.textContent,
      ).toBe(t("en", "pullRequests.pendingSettlementEstimate"));
      expect(
        degradedRow?.querySelector('[data-slot="pending-settlement-eligible"]')?.textContent,
      ).toBe(t("en", "pullRequests.pendingSettlementEligibleAt", { time: ELIGIBLE_UTC }));
      expect(
        rowOf(trusted.attempt_id)?.querySelector('[data-slot="pending-settlement-estimate"]'),
      ).toBeNull();
    } finally {
      await unmount();
    }
  });

  test("a copied pending row keeps its feedback when an older row is inserted above it", async () => {
    jest.useFakeTimers();
    const copied = { ...SETTLEMENT, attempt_id: "9f2c1d4e-aaaa-bbbb-cccc-000000000054" };
    const older = {
      ...SETTLEMENT,
      attempt_id: "9f2c1d4e-aaaa-bbbb-cccc-000000000055",
      deadline_ms: Date.UTC(2099, 0, 2, 2, 0, 0),
      settlement_eligible_at_ms: Date.UTC(2099, 0, 2, 2, 15, 0),
    };
    const sceneValue = failuresOnly();
    const stub = detailFetch(() => sceneValue);
    let failuresReads = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const response = await stub.fetch(input);
      if (!String(input).includes("/failures?")) return response;
      failuresReads += 1;
      const body = (await response.json()) as Record<string, unknown>;
      return jsonResponse({ ...body, pending: failuresReads === 1 ? [copied] : [older, copied] });
    }) as unknown as typeof fetch;
    const { container, win, unmount } = await mountDetailView(sceneValue, undefined, {
      fetch: fetchImpl,
    });
    try {
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.resolve() },
      });
      const rowOf = (id: string) =>
        [
          ...container.querySelectorAll<HTMLElement>('[data-slot="pending-settlement"]'),
        ].find((row) => (row.textContent ?? "").includes(id));
      await press(win, rowOf(copied.attempt_id)?.querySelector('[data-slot="copy-pending"]'));
      expect(
        rowOf(copied.attempt_id)?.querySelector('[data-slot="copy-pending"]')?.textContent,
      ).toBe(t("en", "pullRequests.copyCopied"));

      await press(
        win,
        container.querySelector<HTMLElement>('[data-slot="failure-scope"] [role="combobox"]'),
      );
      const allOption = [...win.document.querySelectorAll('[role="option"]')].find(
        (row) => row.textContent === t("en", "pullRequests.failureScopeAll"),
      );
      await press(win, allOption as unknown as Element);

      const rows = [
        ...container.querySelectorAll<HTMLElement>('[data-slot="pending-settlement"]'),
      ];
      expect(rows).toHaveLength(2);
      expect(rows[0]?.textContent ?? "").toContain(older.attempt_id);
      expect(
        rowOf(copied.attempt_id)?.querySelector('[data-slot="copy-pending"]')?.textContent,
      ).toBe(t("en", "pullRequests.copyCopied"));
    } finally {
      jest.useRealTimers();
      await unmount();
    }
  });

  test("the pending block stays visible before the scope selector when there are no terminal failure rows", async () => {
    const sceneValue = failuresOnly([]);
    const { container, win, unmount } = await mountDetailView(sceneValue, undefined, {
      fetch: withPending(sceneValue, [SETTLEMENT]),
    });
    try {
      const failuresTab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) =>
        (tab.getAttribute("aria-label") ?? "").startsWith(t("en", "pullRequests.failures")),
      );
      await press(win, failuresTab);
      expect(container.querySelectorAll('[data-slot="failure-stage"]')).toHaveLength(0);
      expect(
        [
          ...container.querySelectorAll(
            '[data-slot="pending-settlements"], [data-slot="failure-scope"]',
          ),
        ].map((node) => node.getAttribute("data-slot")),
      ).toEqual(["pending-settlements", "failure-scope"]);
      expect(container.querySelector('[data-slot="pending-settlements"]')).not.toBeNull();
      expect(container.textContent ?? "").toContain(t("en", "pullRequests.noFailures"));
    } finally {
      await unmount();
    }
  });

  test("a failed refresh hides the stale pending block until a successful retry", async () => {
    const sceneValue = failuresOnly();
    const stub = detailFetch(() => sceneValue);
    const okBody = async (input: RequestInfo | URL, pending: PendingUnknownSettlement[]) => {
      const response = await stub.fetch(input);
      const body = (await response.json()) as Record<string, unknown>;
      return jsonResponse({ ...body, pending });
    };
    const FRESH: PendingUnknownSettlement = {
      ...SETTLEMENT,
      attempt_id: "9f2c1d4e-aaaa-bbbb-cccc-000000000047",
      observation_message: "The retried read observed the attempt.",
    };
    let failuresReads = 0;
    const retryGate = Promise.withResolvers<void>();
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (!String(input).includes("/failures?")) return stub.fetch(input);
      failuresReads += 1;
      if (failuresReads === 1) return okBody(input, [SETTLEMENT]);
      if (failuresReads === 2) throw new Error("network down");
      await retryGate.promise;
      return okBody(input, [FRESH]);
    }) as unknown as typeof fetch;
    const { container, win, unmount } = await mountDetailView(sceneValue, undefined, {
      fetch: fetchImpl,
    });
    try {
      expect(container.querySelector('[data-slot="pending-settlements"]')).not.toBeNull();

      const scopeControl = container.querySelector<HTMLElement>(
        '[data-slot="failure-scope"] [role="combobox"]',
      );
      await press(win, scopeControl);
      const allOption = [...win.document.querySelectorAll('[role="option"]')].find(
        (row) => row.textContent === t("en", "pullRequests.failureScopeAll"),
      );
      await press(win, allOption as unknown as Element);

      expect(failuresReads).toBe(2);
      expect(container.querySelector('[data-slot="pending-settlements"]')).toBeNull();
      expect(container.querySelector('[data-slot="long-list-error"]')?.textContent).toContain(
        t("en", "common.loadFailed"),
      );

      await press(win, container.querySelector('[data-slot="long-list-error"] button'));
      expect(failuresReads).toBe(3);
      expect(container.querySelector('[data-slot="pending-settlements"]')).toBeNull();

      await act(async () => retryGate.resolve());
      const restored = container.querySelector<HTMLElement>('[data-slot="pending-settlements"]');
      expect(restored).not.toBeNull();
      expect(restored?.textContent ?? "").toContain(FRESH.attempt_id);
      expect(container.querySelector('[data-slot="long-list-error"]')).toBeNull();
    } finally {
      await unmount();
    }
  });

  test("a clipboard write that throws synchronously reports the failure", async () => {
    const { container, win, unmount } = await mountDetailView(failuresOnly());
    Object.defineProperty(win.navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: () => {
          throw new Error("clipboard is blocked");
        },
      },
    });
    const problems: unknown[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => {
      problems.push(args[0]);
    };
    try {
      const button = container.querySelector<HTMLElement>('[data-slot="copy-error"]');
      await press(win, button);
      expect(button?.textContent).toBe(t("en", "pullRequests.copyFailed"));
      expect(problems).toEqual([]);
    } finally {
      console.error = realError;
      await unmount();
    }
  });

  test("a failure's remaining output is folded until the reader opens the disclosure", async () => {
    const error = "first line\nsecond line\nthird line";
    const { container, win, unmount } = await mountDetailView(
      failuresOnly([historical({ stage: "sandbox", error, created_at: "2026-10-31 23:00:00" })]),
    );
    try {
      const details = () => container.querySelector<HTMLDetailsElement>('[role="tabpanel"] details');
      const summary = () => details()?.querySelector("summary");
      const output = () => details()?.querySelector("pre")?.textContent ?? "";
      const block = () => container.querySelector('[role="tabpanel"] li[data-tone="danger"]');
      expect(details()?.open).toBe(false);
      expect(block()?.querySelector("p")?.textContent).toBe("first line");
      expect(summary()?.textContent).toBe(t("en", "pullRequests.failureRemainingOutput"));

      await press(win, summary());
      expect(details()?.open).toBe(true);
      expect(output()).toBe("second line\nthird line");
      expect(output().startsWith("first line")).toBe(false);

      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: (text: string) => {
            written.push(text);
            return Promise.resolve();
          },
        },
      });
      await press(win, container.querySelector('[data-slot="copy-error"]'));
      expect(written).toEqual([error]);
    } finally {
      await unmount();
    }
  });

  test("under StrictMode's double mount a copy's outcome still renders", async () => {
    jest.useFakeTimers();
    const { container, win, unmount } = await mountDetailView(failuresOnly(), (view) =>
      createElement(StrictMode, null, view),
    );
    try {
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.resolve() },
      });
      const button = container.querySelector<HTMLElement>('[data-slot="copy-error"]');
      expect(button?.textContent).toBe(t("en", "pullRequests.copyError"));
      await press(win, button);
      expect(button?.textContent).toBe(t("en", "pullRequests.copyCopied"));
    } finally {
      jest.useRealTimers();
      await unmount();
    }
  });

  test("copying a second error block does not cancel the first block's revert", async () => {
    jest.useFakeTimers();
    const { container, win, unmount } = await mountDetailView(
      failuresOnly([
        historical({ stage: "sandbox", error: "first block", created_at: "2026-10-31 23:00:00" }),
        historical({ stage: "review", error: "second block", created_at: "2026-10-30 23:00:00" }),
      ]),
    );
    try {
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.resolve() },
      });
      const copyButtons = () => [...container.querySelectorAll<HTMLElement>('[data-slot="copy-error"]')];
      expect(copyButtons()).toHaveLength(2);

      await press(win, copyButtons()[0]);
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
      await press(win, copyButtons()[1]);
      expect(copyButtons()[0]?.textContent).toBe(t("en", "pullRequests.copyCopied"));
      expect(copyButtons()[1]?.textContent).toBe(t("en", "pullRequests.copyCopied"));

      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
      expect(copyButtons()[0]?.textContent).toBe(t("en", "pullRequests.copyError"));
      expect(copyButtons()[1]?.textContent).toBe(t("en", "pullRequests.copyCopied"));

      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
      expect(copyButtons()[1]?.textContent).toBe(t("en", "pullRequests.copyError"));
    } finally {
      jest.useRealTimers();
      await unmount();
    }
  });

  test("a clipboard write that settles after unmount updates nothing", async () => {
    const { promise: pendingWrite, resolve: settleWrite } = Promise.withResolvers<void>();
    jest.useFakeTimers();
    const { container, win, unmount } = await mountDetailView(failuresOnly());
    Object.defineProperty(win.navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => pendingWrite },
    });
    const problems: string[] = [];
    const realConsole = { error: console.error, warn: console.warn, log: console.log };
    const record = (name: string) => (...args: unknown[]) => {
      problems.push(`${name}: ${args.map(String).join(" ")}`);
    };
    console.error = record("error");
    console.warn = record("warn");
    console.log = record("log");
    try {
      const button = container.querySelector<HTMLElement>('[data-slot="copy-error"]');
      await press(win, button);
      expect(button?.textContent).toBe(t("en", "pullRequests.copyError"));
      await unmount();
      const timersAfterUnmount = jest.getTimerCount();
      await act(async () => {
        settleWrite();
      });
      await act(async () => {});
      expect(jest.getTimerCount()).toBe(timersAfterUnmount);
      expect(problems).toEqual([]);
    } finally {
      jest.useRealTimers();
      console.error = realConsole.error;
      console.warn = realConsole.warn;
      console.log = realConsole.log;
      await unmount();
    }
  });

  test("a target switch in place discards the previous target's record pages", async () => {
    const finding = (id: string, title: string): PullRequestFinding => ({
      finding_id: id,
      severity: "must-fix",
      title,
      file_path: "",
      line: null,
      body: "",
      review_round: null,
    });
    const targetA = scene({ findings: page([finding("a-1", "App A finding")]) }, { title: "App A pull request" });
    const targetB = scene({ findings: page([finding("b-1", "App B finding")]) }, { title: "App B pull request" });
    const { text, fetches, switchTarget, unmount } = await mountTabAcrossTargets("acme/web/133", (targetId) =>
      targetId === "1" ? targetA : targetB,
    );
    try {
      expect(text()).toContain("App A pull request");
      expect(text()).toContain("App A finding");

      await switchTarget("2");

      expect(text()).toContain("App B pull request");
      expect(text()).toContain("App B finding");
      expect(text()).not.toContain("App A finding");
      expect(text()).not.toContain("App A pull request");
      const requested = (suffix: string) => fetches.some((url) => url.endsWith(suffix));
      expect(requested("/api/targets/2/pull-requests/acme/web/133")).toBe(true);
      expect(
        requested("/api/targets/2/pull-requests/acme/web/133/findings?offset=0&limit=10&include_resolved=1"),
      ).toBe(true);
    } finally {
      await unmount();
    }
  });

  test("without a Clipboard API the copy control stays and reports the failure", async () => {
    const { container, win, unmount } = await mountDetailView(failuresOnly());
    Object.defineProperty(win.navigator, "clipboard", { configurable: true, value: undefined });
    try {
      const copyButton = container.querySelector<HTMLElement>('[data-slot="copy-error"]');
      expect(copyButton).not.toBeNull();
      await press(win, copyButton);
      expect(copyButton?.textContent).toBe(t("en", "pullRequests.copyFailed"));
      expect(
        [...container.querySelectorAll('[role="status"], [aria-live]')].filter((node) =>
          (node.textContent ?? "").includes(t("en", "pullRequests.copyFailed")),
        ),
      ).toHaveLength(0);
    } finally {
      await unmount();
    }
  });
});

describe("the failures scope control reaches history over the wire", () => {
  // A passing current head: the head-scope failures page is empty and the
  // count is 0, while one failure stays reachable under `scope=all`. The
  // stub enforces the route's scope vocabulary, so a request that forgets or
  // misspells it answers the head page or a 400, not the history rows.
  const headPassing = () =>
    scene(
      { findings: page([]), reviews: page([]), failures: page(FAILURES), headFailures: page([]) },
      {},
      DETAIL.latest_review,
      0,
    );
  const scopeControl = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[data-slot="failure-scope"] [role="combobox"]');

  test("the default read is head-scoped and the scope select reaches the history rows", async () => {
    const { container, win, fetches, unmount } = await mountDetailView(headPassing());
    try {
      const failuresTab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) =>
        (tab.getAttribute("aria-label") ?? "").startsWith(t("en", "pullRequests.failures")),
      );
      await press(win, failuresTab);

      // The landing read asks the bare failures URL — no scope param — and a
      // passing head shows zero rows, zero count, and no danger dot.
      const failuresReads = fetches.filter((url) => url.includes("/failures?"));
      expect(failuresReads).toHaveLength(1);
      expect(failuresReads[0]).not.toContain("scope=");
      expect(container.querySelectorAll('[data-slot="failure-stage"]')).toHaveLength(0);
      expect(failuresTab?.textContent).toContain("0");
      expect(container.querySelector('[data-slot="metric-band"]')).toBeNull();
      expect(container.querySelector('[role="tabpanel"] p')?.textContent).toBe(
        t("en", "pullRequests.noFailures"),
      );
      expect(scopeControl(container)?.getAttribute("aria-label")).toBe(
        t("en", "pullRequests.failureScope"),
      );
      expect(scopeControl(container)?.textContent).toContain(t("en", "pullRequests.failureScopeHead"));

      // "All history" must actually reach the route: scope=all on the wire,
      // the historical row on screen.
      await press(win, scopeControl(container));
      const allOption = [...win.document.querySelectorAll('[role="option"]')].find(
        (row) => row.textContent === t("en", "pullRequests.failureScopeAll"),
      );
      expect(allOption).toBeDefined();
      await press(win, allOption as unknown as Element);

      const scoped = fetches.filter((url) => url.includes("/failures?")).at(-1) ?? "";
      expect(scoped).toContain("scope=all");
      expect(scoped).toContain("offset=0");
      expect(container.querySelectorAll('[data-slot="failure-stage"]')).toHaveLength(1);
      expect(container.textContent ?? "").toContain("sandbox");
      expect(scopeControl(container)?.textContent).toContain(t("en", "pullRequests.failureScopeAll"));
    } finally {
      await unmount();
    }
  });

  test("the scope control labels localize", async () => {
    const built = headPassing();
    const pr = built.detail.pull_request;
    const stub = detailFetch(() => built);
    const { container, win, unmount } = await mountView(
      createElement(PullRequestDetail, {
        locale: "zh_CN",
        scope: { kind: "target", targetId: "1" },
        prKey: `${pr.owner}/${pr.repo}/${pr.number}`,
        prRef: { owner: pr.owner, repo: pr.repo, number: pr.number },
        onBack: () => {},
      }),
      { fetch: stub.fetch },
    );
    try {
      const failuresTab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) =>
        (tab.getAttribute("aria-label") ?? "").startsWith(t("zh_CN", "pullRequests.failures")),
      );
      await press(win, failuresTab);

      expect(container.querySelectorAll('[data-slot="failure-stage"]')).toHaveLength(0);
      expect(failuresTab?.textContent).toContain("0");
      expect(container.querySelector('[data-slot="metric-band"]')).toBeNull();
      expect(scopeControl(container)?.getAttribute("aria-label")).toBe(
        t("zh_CN", "pullRequests.failureScope"),
      );
      await press(win, scopeControl(container));
      const allOption = [...win.document.querySelectorAll('[role="option"]')].find(
        (row) => row.textContent === t("zh_CN", "pullRequests.failureScopeAll"),
      );
      expect(allOption).toBeDefined();
      await press(win, allOption as unknown as Element);
      expect(container.querySelectorAll('[data-slot="failure-stage"]')).toHaveLength(1);
    } finally {
      await unmount();
    }
  });
});

describe("pull request detail warm revalidation", () => {
  test("a failed stale revalidation keeps the warm detail and shows a notice", async () => {
    const url = "/dashboard/api/targets/1/pull-requests/acme/web/133";
    const { win, cleanup } = installDom("http://localhost/dashboard/apps/1");
    const realFetch = globalThis.fetch;
    jest.useFakeTimers();
    const startedAt = Date.now();
    jest.setSystemTime(startedAt);
    try {
      globalThis.fetch = (async () => jsonResponse(DETAIL)) as unknown as typeof fetch;
      await cachedApiJson(url).promise;
      jest.setSystemTime(startedAt + 20_000);
      globalThis.fetch = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;

      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () =>
        root.render(
          createElement(PullRequestDetail, {
            locale: "en",
            scope: { kind: "target", targetId: "1" },
            prKey: "acme/web/133",
            prRef: { owner: "acme", repo: "web", number: 133 },
            onBack: () => {},
          }),
        ),
      );
      for (let flush = 0; flush < 6; flush += 1) await act(async () => {});

      const text = container.textContent ?? "";
      expect(text).toContain("Fix the login flow");
      expect(text).toContain(t("en", "common.loadFailed"));
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      await act(async () => root.unmount());
    } finally {
      globalThis.fetch = realFetch;
      jest.useRealTimers();
      cleanup();
    }
  });
});

/**
 * Pinned rescue-card selectors / props for Task 4:
 * - Rescue card root: `data-slot="quota-rescue-card"` rendered per plan-level
 *   `quota` failure row (`stage === "quota"` and `error` not naming
 *   `QUOTA_BOT_SKIP_REASON`).
 * - Optional props on `PullRequestDetail` and `AppPullRequestsTab`:
 *   `deploymentMode`, `planId`, `canManage`. Admin CTA text is `Top up Credits`
 *   (EN) / `补充 Credits` (ZH); modal opener comes from `WorkspaceBillingContext`.
 */
describe("PR detail Escape shortcut (queue return vs drawer priority)", () => {
  async function mountOpenPr() {
    const detailScene = scene();
    const head = detailScene.detail.pull_request;
    const initialPr = `${head.owner}/${head.repo}/${head.number}`;
    const searches: AppDetailSearch[] = [];
    const stub = detailFetch(() => detailScene);
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (/\/pull-requests$/.test(url.pathname)) {
        return jsonResponse({ pull_requests: [], repos: [] });
      }
      return stub.fetch(input, init);
    }) as typeof fetch;
    function Harness() {
      const [search, setSearch] = useState<AppDetailSearch>({
        tab: "settings",
        window: "30",
        repo: "",
        pr: initialPr,
      });
      return createElement(AppPullRequestsTab, {
        locale: "en",
        scope: { kind: "target", targetId: "1" },
        search,
        onSearch: (next: AppDetailSearch) => {
          searches.push(next);
          setSearch(next);
        },
        canManage: true,
      });
    }
    const mounted = await mountView(createElement(Harness), {
      fetch: fetchImpl,
      url: `http://localhost/dashboard/acme/prs?pr=${encodeURIComponent(initialPr)}`,
    });
    for (let i = 0; i < 10 && mounted.container.querySelector('[data-slot="pr-detail-actionbar"]') === null; i += 1) {
      await act(async () => Bun.sleep(0));
    }
    return { ...mounted, searches };
  }

  async function pressEscape(win: Window): Promise<void> {
    await act(async () => {
      win.document.body.dispatchEvent(
        new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as never,
      );
    });
    for (let i = 0; i < 6; i += 1) await act(async () => Bun.sleep(0));
  }

  test("Esc with no drawer open returns to the queue via onSearch", async () => {
    const view = await mountOpenPr();
    try {
      expect(view.container.querySelector('[data-slot="pr-detail-actionbar"]')).not.toBeNull();
      await pressEscape(view.win);
      expect(view.searches.at(-1)?.pr).toBe("");
      expect(view.container.querySelector('[data-slot="pr-queue-stream"]')).not.toBeNull();
      expect(view.container.querySelector('[data-slot="pr-detail-actionbar"]')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("Esc with Fix Prompt drawer open closes the drawer first and never navigates back", async () => {
    const view = await mountOpenPr();
    try {
      const openBtn = view.container.querySelector('[data-slot="copy-fix-prompt"]');
      expect(openBtn).not.toBeNull();
      await press(view.win, openBtn);
      for (let i = 0; i < 10 && view.win.document.querySelector('[data-slot="fix-prompt-drawer"]') === null; i += 1) {
        await act(async () => Bun.sleep(0));
      }
      expect(view.win.document.querySelector('[data-slot="fix-prompt-drawer"]')).not.toBeNull();

      await pressEscape(view.win);

      expect(view.searches.some((next) => next.pr === "")).toBe(false);
      expect(view.container.querySelector('[data-slot="pr-detail-actionbar"]')).not.toBeNull();
      const drawer = view.win.document.querySelector('[data-slot="fix-prompt-drawer"]');
      expect(drawer === null || drawer.getAttribute("data-state") !== "open").toBe(true);

      // Once the drawer is closed, the next Esc returns to the queue as usual.
      await pressEscape(view.win);
      expect(view.searches.at(-1)?.pr).toBe("");
      expect(view.container.querySelector('[data-slot="pr-queue-stream"]')).not.toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("Esc with an open severity Select dropdown closes only the dropdown and stays on PR detail", async () => {
    const view = await mountOpenPr();
    try {
      for (let i = 0; i < 20 && view.container.querySelector<HTMLButtonElement>('[data-slot="severity-filter"] [role="combobox"]')?.disabled !== false; i += 1) {
        await act(async () => Bun.sleep(0));
      }
      const trigger = view.container.querySelector<HTMLButtonElement>('[data-slot="severity-filter"] [role="combobox"]');
      expect(trigger).not.toBeNull();
      expect(trigger?.disabled).toBe(false);

      await press(view.win, trigger);
      for (let i = 0; i < 10 && view.win.document.querySelector('[data-slot="select-content"]') === null; i += 1) {
        await act(async () => Bun.sleep(0));
      }
      const content = view.win.document.querySelector('[data-slot="select-content"]');
      expect(content).not.toBeNull();

      // Dispatch from the focused popup node so Radix's bubble-phase Escape runs first.
      const target = view.win.document.activeElement ?? content!;
      await act(async () => {
        target.dispatchEvent(
          new view.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as never,
        );
      });
      for (let i = 0; i < 8; i += 1) await act(async () => Bun.sleep(0));

      expect(view.searches.some((next) => next.pr === "")).toBe(false);
      expect(view.container.querySelector('[data-slot="pr-detail-actionbar"]')).not.toBeNull();
      const afterContent = view.win.document.querySelector('[data-slot="select-content"]');
      expect(afterContent === null || afterContent.getAttribute("data-state") !== "open").toBe(true);

      // No popup anymore: the next Esc returns to the queue.
      await pressEscape(view.win);
      expect(view.searches.at(-1)?.pr).toBe("");
    } finally {
      await view.unmount();
    }
  });
});

describe("PullRequestDetail Top-Up quota failure rescue", () => {
  const PR_URL =
    "http://localhost/dashboard/ws_acme/repos/1?tab=pull-requests&pr=octocat%2Fhello-world%2F7";

  async function mountRescue(options: {
    failureKind?: "plan" | "bot" | "non-quota";
    deploymentMode?: "saas" | "self-hosted";
    planId?: string;
    canManage?: boolean;
    locale?: "en" | "zh_CN";
  }) {
    const locale = options.locale ?? "en";
    const deploymentMode = options.deploymentMode ?? "saas";
    const planId = options.planId === undefined ? "pro" : options.planId;
    const canManage = options.canManage ?? true;
    const failureKind = options.failureKind ?? "plan";

    const { WorkspaceBillingProvider } = await import("../../src/spa/workspace-billing");
    const { TopUpCreditsModal } = await import("../../src/spa/components/TopUpCreditsModal");

    const row =
      failureKind === "non-quota"
        ? { ...quotaRefusalFailure("plan"), stage: "sandbox", error: "exit 1: boom", error_code: "review.sandbox" }
        : quotaRefusalFailure(failureKind);
    const sceneValue = scene({ failures: page([row]) });
    const stub = detailFetch(() => sceneValue);
    const checkoutBodies: Array<Record<string, unknown>> = [];

    const customFetch = (async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname.endsWith("/api/billing/catalog")) {
        return jsonResponse({
          checkoutOpen: true,
          plans: [],
          packs: [
            {
              id: "pack_rescue_synth",
              name: "Rescue Runtime Pack",
              priceCents: 1200,
              creditMicros: 48_000_000,
              maxQuantity: 5,
              sortOrder: 10,
              packVersionId: "pack_rescue_synth:v1",
            },
          ],
        });
      }
      if (method === "POST" && url.pathname.endsWith("/api/billing/top-up/checkout")) {
        checkoutBodies.push(init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {});
        return jsonResponse({
          commandId: "cmd_rescue_synth",
          handoffUrl: "https://billing.example.test/checkout/rescue",
          payload: "eyJ0ZXN0Ijp0cnVlfQ",
          signature: "d".repeat(64),
        });
      }
      if (url.pathname.endsWith("/api/settings/review-usage")) {
        return jsonResponse({
          month: "2026-12",
          sharedReviews: 1,
          ownReviews: 0,
          sharedBot: "available",
          plan: { id: planId ?? "pro", name: "Pro" },
          usageBreakdown: { sharedCreditsMicros: 0, ownCreditsMicros: 0 },
          quota: null,
        });
      }
      if (url.pathname.endsWith("/api/billing/lots") || url.pathname.endsWith("/api/billing/ledger")) {
        return jsonResponse({ items: [], nextCursor: null });
      }
      if (url.pathname.endsWith("/api/billing")) {
        return jsonResponse({
          workspaceId: "ws_acme",
          plan: { id: planId ?? "pro", name: planId === "free" ? "Free" : "Pro" },
          billingConfigured: true,
          subscription: {
            status: "active",
            paymentStatus: "current",
            currentPeriodStart: "2026-12-01T00:00:00.000Z",
            currentPeriodEnd: "2027-01-01T00:00:00.000Z",
            cancelAtPeriodEnd: false,
            graceUntil: null,
          },
          credits: { balanceMicros: 0, reservedMicros: 0, includedRemainingMicros: 0 },
          lowBalanceWarningPercent: 22,
          pendingFreeGrant: null,
          lots: [],
          ledger: [],
        });
      }
      return stub.fetch(input as Parameters<typeof globalThis.fetch>[0], init);
    }) as typeof globalThis.fetch;

    const boot: SpaBoot = {
      locale,
      login: "synthetic-rescue",
      name: "Synthetic Rescue",
      workspaceRef: "ws_acme",
      deploymentMode,
      supportGrants: [],
      memberships: [
        {
          id: "ws_acme",
          slug: "acme",
          name: "Acme",
          role: canManage ? "owner" : "member",
          plan: planId === "free" ? "Free" : "Pro",
          planId: planId ?? "pro",
        },
      ],
    };

    const view = await mountDetailView(
      sceneValue,
      (element) =>
        createElement(
          WorkspaceBillingProvider,
          { boot, workspaceRef: "ws_acme" },
          createElement("div", null, element, createElement(TopUpCreditsModal)),
        ),
      {
        fetch: customFetch,
        detailProps: { deploymentMode, planId, canManage, locale },
        url: PR_URL,
      },
    );

    winSubmitStub(view.win);
    const failuresTab = [...view.container.querySelectorAll('[role="tab"]')].find((tab) =>
      tab.textContent?.includes(t(locale, "pullRequests.failures")),
    );
    if (failuresTab !== undefined) {
      await press(view.win, failuresTab);
      for (let i = 0; i < 6; i += 1) await act(async () => {});
    }

    return {
      ...view,
      checkoutBodies,
      card: () => view.container.querySelector('[data-slot="quota-rescue-card"]'),
    };
  }

  function winSubmitStub(win: { HTMLFormElement: { prototype: { submit: () => void } } }): void {
    win.HTMLFormElement.prototype.submit = function noopSubmit() {} as () => void;
  }

  const topUpButtonIn = (card: Element): HTMLButtonElement | undefined =>
    [...card.querySelectorAll("button")].find((button) =>
      /top\s*up|补充\s*credits/i.test(button.textContent ?? ""),
    ) as HTMLButtonElement | undefined;

  test("AppPullRequestsTab forwards deploymentMode, planId and canManage to the PR detail rescue card", async () => {
    const { AppPullRequestsTab } = await import("../../src/spa/pages/AppPullRequestsTab");
    const { WorkspaceBillingProvider } = await import("../../src/spa/workspace-billing");
    const sceneValue = scene({ failures: page([quotaRefusalFailure("plan")]) });
    const stub = detailFetch(() => sceneValue);
    const boot = {
      locale: "en",
      workspaceRef: "ws_acme",
      deploymentMode: "saas",
      memberships: [{ id: "ws_acme", slug: "acme", name: "Acme", role: "owner", planId: "pro", plan: "Pro" }],
    } as SpaBoot;
    const tabProps = {
      locale: "en",
      scope: { kind: "target", targetId: "1" },
      search: { tab: "installations", window: "7", repo: "", pr: "octocat/hello-world/7" },
      onSearch: () => {},
      deploymentMode: "saas",
      planId: "pro",
      canManage: true,
    } as unknown as Parameters<typeof AppPullRequestsTab>[0];
    const view = await mountView(
      createElement(
        WorkspaceBillingProvider,
        { boot, workspaceRef: "ws_acme" },
        createElement(AppPullRequestsTab, tabProps),
      ),
      { fetch: stub.fetch, url: PR_URL },
    );
    try {
      const failuresTab = [...view.container.querySelectorAll('[role="tab"]')].find((tab) =>
        tab.textContent?.includes(t("en", "pullRequests.failures")),
      );
      if (failuresTab !== undefined) await press(view.win, failuresTab);
      for (let i = 0; i < 6; i += 1) await act(async () => {});
      expect(view.container.querySelector('[data-slot="quota-rescue-card"]')).not.toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("admin sees Top up Credits rescue CTA on plan quota failure and checkout carries from=<PR path> returnPath", async () => {
    const view = await mountRescue({ failureKind: "plan", canManage: true });
    try {
      const card = view.card();
      expect(card, "quota rescue card on plan-level quota failure").not.toBeNull();
      const cta = topUpButtonIn(card!);
      expect(cta).toBeTruthy();
      expect(cta!.textContent).toContain("Top up Credits");

      await press(view.win, cta);
      for (let i = 0; i < 8; i += 1) await act(async () => {});
      const dialog = view.win.document.querySelector('[role="dialog"]');
      expect(dialog, "admin Top-Up modal opens from rescue card").not.toBeNull();

      const checkoutButton = [...dialog!.querySelectorAll("button")].find((button) =>
        /checkout/i.test(button.textContent ?? ""),
      );
      expect(checkoutButton).toBeTruthy();
      await press(view.win, checkoutButton as unknown as Element);
      for (let i = 0; i < 8; i += 1) await act(async () => {});

      expect(view.checkoutBodies.length).toBeGreaterThanOrEqual(1);
      const returnPath = String(view.checkoutBodies.at(-1)!["returnPath"] ?? "");
      const parsed = new URL(returnPath, "http://localhost");
      expect(parsed.origin).toBe("http://localhost");
      expect(parsed.pathname).toBe("/dashboard/ws_acme/settings");
      expect(parsed.searchParams.get("tab")).toBe("plan-usage");
      const from = parsed.searchParams.get("from");
      expect(typeof from).toBe("string");
      expect(from!.startsWith("/dashboard/")).toBe(true);
      const decodedFrom = decodeURIComponent(from!);
      expect(decodedFrom).toContain("hello-world");
      expect(decodedFrom).toContain("pr=");
    } finally {
      await view.unmount();
    }
  });

  for (const locale of ["en", "zh_CN"] as const) {
    test(`member sees admin Top-Up read-only guidance and no purchase CTA on quota failure (${locale})`, async () => {
      const view = await mountRescue({ failureKind: "plan", canManage: false, locale });
      try {
        const card = view.card();
        expect(card).not.toBeNull();
        expect(topUpButtonIn(card!)).toBeUndefined();
        expect(card!.textContent).toMatch(locale === "en" ? /admin/i : /管理员/);
      } finally {
        await view.unmount();
      }
    });
  }

  test("negative control: per-bot QUOTA_BOT_SKIP_REASON refusal renders no rescue card even for admin", async () => {
    const view = await mountRescue({ failureKind: "bot", canManage: true });
    try {
      expect(view.container.textContent).toContain(QUOTA_BOT_REFUSAL_REASON);
      expect(view.card()).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("negative control: non-quota failure renders no rescue card", async () => {
    const view = await mountRescue({ failureKind: "non-quota", canManage: true });
    try {
      expect(view.card()).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  for (const excluded of [
    { name: "self-hosted", deploymentMode: "self-hosted" as const, planId: "pro" },
    { name: "unlimited", deploymentMode: "saas" as const, planId: "unlimited" },
  ]) {
    test(`suppressed on ${excluded.name} even for admin and plan quota failure`, async () => {
      const view = await mountRescue({
        failureKind: "plan",
        deploymentMode: excluded.deploymentMode,
        planId: excluded.planId,
        canManage: true,
      });
      try {
        expect(view.card()).toBeNull();
      } finally {
        await view.unmount();
      }
    });
  }
});

describe("PR detail finding selection for Copy Fix Prompt (N)", () => {
  const wireRow = (id: string, severity: string, title: string, extra: Record<string, unknown> = {}) => ({
    finding_id: id,
    severity,
    title,
    file_path: `src/${id}.ts`,
    line: 3,
    body: `Body of ${title}.`,
    review_round: 1,
    ...extra,
  });

  const parsedPage = (items: readonly unknown[], total = items.length) => {
    const parsed = parseRecordPage("findings", { items, total, limit: 50 });
    expect(parsed).not.toBeNull();
    return parsed!;
  };

  const wireItems = [
    wireRow("sel-a", "must-fix", "Selected alpha bug"),
    wireRow("sel-b", "should-fix", "Selected beta risk"),
    // Extra wire fields never survive parsePullRequestFinding; server list rows are open by contract.
    wireRow("sel-c", "must-fix", "Third gamma bug", { state: "resolved", status: "resolved" }),
  ];
  const pageOne = parsedPage(wireItems, 3).items;
  const [openA, openB, thirdC] = pageOne as [PullRequestFinding, PullRequestFinding, PullRequestFinding];

  const boxesOf = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLInputElement>('[data-slot="finding-select"]')];
  const boxFor = (container: HTMLElement, item: PullRequestFinding) =>
    boxesOf(container).find((box) => box.getAttribute("aria-label")?.includes(item.title))!;
  const buttonOf = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>('[data-slot="copy-fix-prompt"]')!;
  async function clickBox(win: Window, box: HTMLInputElement): Promise<void> {
    void win;
    await act(async () => {
      box.click();
    });
    for (let i = 0; i < 3; i += 1) await act(async () => {});
  }

  test("parses wire rows via parseRecordPage, leaves open findings unchecked, and toggles them independently", async () => {
    expect(thirdC).not.toHaveProperty("state");
    expect(thirdC).not.toHaveProperty("status");
    const built = scene({ findings: parsedPage(wireItems, 3) });
    const selectionRows = built.pages.findings.items;
    const { container, win, unmount } = await mountView(
      createElement(PullRequestDetailView, {
        locale: "en",
        detail: built.detail,
        scope: { kind: "target", targetId: "1" },
        records: recordsOf(built.pages),
        onEnsureSection: () => {},
        onLoadPage: () => {},
      }),
    );
    try {
      const boxes = boxesOf(container);
      expect(boxes).toHaveLength(3);
      expect(boxes.every((box) => box.type === "checkbox")).toBe(true);
      for (const item of selectionRows) {
        expect(boxFor(container, item), `checkbox labelled with ${item.title}`).toBeDefined();
        expect(boxFor(container, item).checked).toBe(false);
      }
      expect(buttonOf(container).textContent?.trim()).toBe(t("en", "pullRequests.fixPrompt.label"));
      expect(buttonOf(container).disabled).toBe(false);
      expect(container.querySelector('[data-slot="findings-selection-bar"]')?.textContent).toContain(
        t("en", "pullRequests.findingsLegend", { unresolved: 3, selectable: 3, resolved: 0 }),
      );

      await clickBox(win, boxFor(container, openA));
      expect(boxFor(container, openA).checked).toBe(true);
      expect(boxFor(container, openB).checked).toBe(false);
      await clickBox(win, boxFor(container, openB));
      expect(boxFor(container, openA).checked).toBe(true);
      expect(boxFor(container, openB).checked).toBe(true);
      expect(boxFor(container, thirdC).checked).toBe(false);
      await clickBox(win, boxFor(container, openA));
      expect(boxFor(container, openA).checked).toBe(false);
      expect(boxFor(container, openB).checked).toBe(true);
    } finally {
      await unmount();
    }
  });

  test("keeps cross-page overrides by stable key and fetches all pages filtered by overrides for the drawer prompt", async () => {
    const pageTwoWire = [wireRow("sel-p2", "should-fix", "Page two delta issue")];
    const pageTwoItems = parsedPage(pageTwoWire).items;
    const pageTwoItem = pageTwoItems[0]!;
    const built = scene({ findings: parsedPage(wireItems, 4) }, {}, undefined, 2);
    const base = recordsOf(built.pages);
    const detail = built.detail;
    function PagerHarness() {
      const [pageIndex, setPageIndex] = useState(0);
      const items = pageIndex === 0 ? wireItems : pageTwoWire;
      const records: RecordSections = {
        ...base,
        findings: { ...base.findings, offset: pageIndex === 0 ? 0 : 3, page: parsedPage(items, 4) },
      };
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { type: "button", "data-slot": "test-next-page", onClick: () => setPageIndex((v) => (v + 1) % 2) },
          "next",
        ),
        createElement(PullRequestDetailView, {
          locale: "en",
          detail,
          scope: { kind: "target", targetId: "1" },
          records,
          onEnsureSection: () => {},
          onLoadPage: () => {},
        }),
      );
    }
    const allWire = [...wireItems, ...pageTwoWire];
    const view = await mountView(createElement(PagerHarness), {
      fetch: (async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://localhost");
        const offset = Number(url.searchParams.get("offset") ?? "0");
        const limit = Number(url.searchParams.get("limit") ?? "50");
        return jsonResponse({
          items: allWire.slice(offset, offset + limit),
          total: allWire.length,
          limit,
        });
      }) as typeof fetch,
    });
    try {
      // Explicit selections survive page switches by stable key.
      await clickBox(view.win, boxFor(view.container, openA));
      await clickBox(view.win, boxFor(view.container, thirdC));

      const nextBtn = view.container.querySelector('[data-slot="test-next-page"]')!;
      await press(view.win, nextBtn);
      expect(boxesOf(view.container)).toHaveLength(1);
      expect(boxFor(view.container, pageTwoItem).checked).toBe(false);
      await clickBox(view.win, boxFor(view.container, pageTwoItem));
      await clickBox(view.win, boxFor(view.container, pageTwoItem));
      expect(boxFor(view.container, pageTwoItem).checked).toBe(false);

      await press(view.win, nextBtn);
      expect(boxFor(view.container, openA).checked).toBe(true);
      expect(boxFor(view.container, openB).checked).toBe(false);
      expect(boxFor(view.container, thirdC).checked).toBe(true);

      await press(view.win, buttonOf(view.container));
      for (let i = 0; i < 6; i += 1) await act(async () => {});
      const doc = view.win.document as unknown as Document;
      const textarea = doc.querySelector<HTMLTextAreaElement>('[data-slot="fix-prompt-textarea"]');
      expect(textarea).not.toBeNull();
      const expected = buildPrFixPrompt({
        pr: {
          owner: detail.pull_request.owner,
          repo: detail.pull_request.repo,
          number: detail.pull_request.number,
          headSha: detail.pull_request.head_sha,
        },
        findings: [openA, thirdC],
        scope: "all",
        includeNit: true,
        format: "markdown",
      });
      expect(textarea?.value).toBe(expected ?? "");
      expect(textarea?.value).toContain(openA.title);
      expect(textarea?.value).toContain(thirdC.title);
      expect(textarea?.value).not.toContain(pageTwoItem.title);
      expect(textarea?.value).not.toContain(openB.title);
    } finally {
      await view.unmount();
    }
  });

  test("uses unfiltered PR total under severity filter and keeps empty-finding_id overrides across pages", async () => {
    const untagged = parsedPage([
      wireRow("", "nit", "Untagged nit defect", { file_path: "src/untagged.ts", line: 9 }),
    ]).items[0]!;
    const otherA = parsedPage([wireRow("nit-a", "nit", "Other nit alpha")]).items[0]!;
    const otherB = parsedPage([wireRow("nit-b", "nit", "Other nit beta")]).items[0]!;
    const hiddenMust = parsedPage([wireRow("must-hidden", "must-fix", "Hidden must defect")]).items[0]!;
    const unfiltered = [hiddenMust, untagged, otherA, otherB];
    const built = scene({ findings: parsedPage(wireItems, 25) }, {}, undefined, 2);
    const detail = { ...built.detail, counts: { ...built.detail.counts, findings: 25 } };
    const base = recordsOf(built.pages, 20, "nit");

    function FilteredHarness() {
      const [pageIndex, setPageIndex] = useState(0);
      const pageItems = pageIndex === 0 ? [otherA, untagged] : [untagged, otherB];
      const records: RecordSections = {
        ...base,
        findings: {
          ...base.findings,
          offset: 20 + pageIndex,
          severity: "nit",
          page: parsedPage(pageItems, 12),
        },
      };
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { type: "button", "data-slot": "test-next-page", onClick: () => setPageIndex((v) => (v + 1) % 2) },
          "next",
        ),
        createElement(PullRequestDetailView, {
          locale: "en",
          detail,
          scope: { kind: "target", targetId: "1" },
          records,
          onEnsureSection: () => {},
          onLoadPage: () => {},
        }),
      );
    }

    const view = await mountView(createElement(FilteredHarness), {
      fetch: (async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://localhost");
        const offset = Number(url.searchParams.get("offset") ?? "0");
        const limit = Number(url.searchParams.get("limit") ?? "50");
        return jsonResponse({ items: unfiltered.slice(offset, offset + limit), total: unfiltered.length, limit });
      }) as typeof fetch,
    });
    try {
      // Severity filter shows total=12 nits, but the PR still has findings.
      expect(view.container.querySelector('[data-slot="copy-fix-prompt"]')).not.toBeNull();
      expect(buttonOf(view.container).textContent?.trim()).toBe("Copy Fix Prompt");
      expect(boxFor(view.container, untagged).checked).toBe(false);
      expect(boxFor(view.container, otherA).checked).toBe(false);
      await clickBox(view.win, boxFor(view.container, untagged));
      await clickBox(view.win, boxFor(view.container, otherA));
      expect(boxFor(view.container, untagged).checked).toBe(true);

      await press(view.win, view.container.querySelector('[data-slot="test-next-page"]'));
      expect(boxFor(view.container, untagged).checked).toBe(true);
      expect(boxFor(view.container, otherB).checked).toBe(false);
      await clickBox(view.win, boxFor(view.container, otherB));

      await press(view.win, buttonOf(view.container));
      for (let i = 0; i < 6; i += 1) await act(async () => {});
      const doc = view.win.document as unknown as Document;
      const textarea = doc.querySelector<HTMLTextAreaElement>('[data-slot="fix-prompt-textarea"]');
      const expected = buildPrFixPrompt({
        pr: {
          owner: detail.pull_request.owner,
          repo: detail.pull_request.repo,
          number: detail.pull_request.number,
          headSha: detail.pull_request.head_sha,
        },
        findings: [untagged, otherA, otherB],
        scope: "all",
        includeNit: true,
        format: "markdown",
      });
      expect(textarea?.value).toBe(expected ?? "");
      expect(textarea?.value).toContain(untagged.title);
      expect(textarea?.value).toContain(otherA.title);
      expect(textarea?.value).toContain(otherB.title);
      expect(textarea?.value).not.toContain(hiddenMust.title);
    } finally {
      await view.unmount();
    }
  });

  test("disambiguates untagged findings sharing file/line/title by severity and excludes only the unchecked one", async () => {
    const shared = { file_path: "src/same.ts", line: 5, review_round: 1 };
    const untaggedMay = parsedPage([
      { ...wireRow("", "may-fix", "Same untagged title", shared) },
    ]).items[0]!;
    const untaggedNit = parsedPage([
      { ...wireRow("", "nit", "Same untagged title", shared) },
    ]).items[0]!;
    expect(findingSelectKey(untaggedMay)).not.toBe(findingSelectKey(untaggedNit));

    const allItems = [untaggedMay, untaggedNit];
    const built = scene({ findings: parsedPage(allItems, 2) });
    const { container, win, unmount } = await mountView(
      createElement(PullRequestDetailView, {
        locale: "en",
        detail: built.detail,
        scope: { kind: "target", targetId: "1" },
        records: recordsOf(built.pages),
        onEnsureSection: () => {},
        onLoadPage: () => {},
      }),
      {
        fetch: (async (input: RequestInfo | URL) => {
          const url = new URL(String(input), "http://localhost");
          const offset = Number(url.searchParams.get("offset") ?? "0");
          const limit = Number(url.searchParams.get("limit") ?? "50");
          return jsonResponse({ items: allItems.slice(offset, offset + limit), total: allItems.length, limit });
        }) as typeof fetch,
      },
    );
    try {
      const mayBox = container.querySelector<HTMLInputElement>(
        '[data-severity="may-fix"] [data-slot="finding-select"]',
      );
      const nitBox = container.querySelector<HTMLInputElement>(
        '[data-severity="nit"] [data-slot="finding-select"]',
      );
      expect(mayBox?.checked).toBe(false);
      expect(nitBox?.checked).toBe(false);

      await clickBox(win, mayBox!);
      await clickBox(win, nitBox!);
      expect(mayBox?.checked).toBe(true);
      expect(nitBox?.checked).toBe(true);
      await clickBox(win, mayBox!);
      expect(mayBox?.checked).toBe(false);
      expect(nitBox?.checked).toBe(true);

      await press(win, buttonOf(container));
      for (let i = 0; i < 6; i += 1) await act(async () => {});
      const textarea = (win.document as unknown as Document).querySelector<HTMLTextAreaElement>(
        '[data-slot="fix-prompt-textarea"]',
      );
      const expected = buildPrFixPrompt({
        pr: {
          owner: built.detail.pull_request.owner,
          repo: built.detail.pull_request.repo,
          number: built.detail.pull_request.number,
          headSha: built.detail.pull_request.head_sha,
        },
        findings: [untaggedNit],
        scope: "all",
        includeNit: true,
        format: "markdown",
      });
      expect(textarea?.value).toBe(expected ?? "");
      expect(textarea?.value).toContain("[nit]");
      expect(textarea?.value).not.toContain("[may-fix]");
    } finally {
      await unmount();
    }
  });

  test("Findings toolbar legend and Select all / Clear toggle every open finding", async () => {
    const { container, win, unmount } = await mountView(
      createElement(PullRequestDetailView, {
        locale: "en",
        detail: scene().detail,
        records: recordsOf(scene().pages),
        onEnsureSection: () => {},
        onLoadPage: () => {},
      }),
    );
    try {
      const bar = () => container.querySelector<HTMLElement>('[data-slot="findings-selection-bar"]')!;
      const copy = () => container.querySelector<HTMLButtonElement>('[data-slot="copy-fix-prompt"]')!;
      expect(bar().textContent).toContain(
        t("en", "pullRequests.findingsLegend", { unresolved: 3, selectable: 2, resolved: 0 }),
      );
      expect(copy().textContent?.trim()).toBe(t("en", "pullRequests.fixPrompt.label"));
      expect(
        [...container.querySelectorAll<HTMLInputElement>('[data-slot="finding-select"]')].every((box) => !box.checked),
      ).toBe(true);

      await press(win, bar().querySelector('[data-slot="findings-select-all"]'));
      expect(
        [...container.querySelectorAll<HTMLInputElement>('[data-slot="finding-select"]')].every((box) => box.checked),
      ).toBe(true);
      expect(copy().textContent?.trim()).toBe(t("en", "pullRequests.fixPrompt.label"));

      await press(win, bar().querySelector('[data-slot="findings-clear"]'));
      expect(
        [...container.querySelectorAll<HTMLInputElement>('[data-slot="finding-select"]')].every((box) => !box.checked),
      ).toBe(true);
    } finally {
      await unmount();
    }
  });

  test("feedback controls sit inside expanded .fd while collapsed card shows only rated badge", async () => {
    const finding = { ...scene().pages.findings.items[1]!, review_finding_id: "rf-1" };
    const s = scene({ findings: page([finding], 1) });
    const { container, win, unmount } = await mountView(
      createElement(PullRequestDetailView, {
        locale: "en",
        detail: s.detail,
        records: recordsOf(s.pages),
        onEnsureSection: () => {},
        onLoadPage: () => {},
        canManage: true,
        feedback: [{
          id: "fb-1",
          workspaceId: "ws-1",
          targetId: "t-1",
          reviewFindingId: "rf-1",
          owner: "acme",
          repo: "web",
          prNumber: 133,
          findingId: finding.finding_id,
          signal: "helpful",
          note: null,
          category: "correctness",
          filePath: finding.file_path,
          mergeClass: "should-fix",
          createdBy: "alice",
          createdAt: "2026-12-27T00:00:00.000Z",
          updatedBy: "alice",
          updatedAt: "2026-12-27T00:00:00.000Z",
          promotedAt: null,
          promotedKind: null,
          promotedValue: null,
          promotedScope: null,
        }],
      }),
    );
    try {
      const card = container.querySelector('[data-slot="finding"]')!;
      const fold = card.querySelector<HTMLButtonElement>('button[aria-controls]')!;
      const detail = card.querySelector<HTMLElement>('[data-slot="finding-detail"]')!;
      expect(detail.hidden).toBe(true);
      expect(card.querySelector('[data-slot="finding-rated-badge"]')).not.toBeNull();
      expect(card.querySelector('[data-slot="finding-header"] [data-slot="finding-feedback"]')).toBeNull();
      expect(detail.querySelectorAll('[data-slot="finding-feedback-signal"]')).toHaveLength(4);

      await press(win, fold);
      expect(detail.hidden).toBe(false);
      expect(detail.querySelector('[data-slot="finding-feedback"]')).not.toBeNull();
    } finally {
      await unmount();
    }
  });
});
