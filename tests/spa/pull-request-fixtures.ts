import { act, createElement, useState, type ComponentProps, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { Window } from "happy-dom";
import { AppPullRequestsTab } from "../../src/spa/pages/AppPullRequestsTab";
import {
  PullRequestDetail,
  type RecordSections,
  type SectionState,
} from "../../src/spa/pages/PullRequestDetail";
import type {
  AppDetailSearch,
  PullRequestDetail as PullRequestDetailPayload,
  PullRequestFailure,
  PullRequestFinding,
  PullRequestHead,
  PullRequestLatestReview,
  PullRequestReview,
  PullRequestRow,
  RecordPage,
  RecordPageItems,
  RecordSection,
} from "../../src/spa/pages/data";
import { isFindingSeverity, MUST_FIX_SEVERITY } from "../../src/contracts/finding-severity";
import { installDom } from "./dom";

/** The head row both faces carry: the list adds its aggregates, the detail its totals. */
export const ROW_HEAD: PullRequestHead = {
  number: 42,
  owner: "acme",
  repo: "web",
  title: "Add the export button",
  state: "open",
  head_sha: "aaa111bbb222",
  first_seen_at: "2026-10-28 08:00:00",
  last_seen_at: "2026-11-01 10:00:00",
  reviewing: { state: "none" },
};

export const ROW_OPEN: PullRequestRow = {
  ...ROW_HEAD,
  latest_review: { verdict: "ship it", reviewed_at: "2026-11-01 09:00:00" },
  failure_count: 0,
};

/** The three findings, as the findings section orders them (newest first). */
export const FINDINGS: PullRequestFinding[] = [
  {
    finding_id: "f-1",
    severity: "must-fix",
    title: "Use a parameterized query",
    file_path: "src/db.ts",
    line: 42,
    body: "String interpolation reaches the SQL engine.",
    review_round: 1,
  },
  {
    finding_id: "f-2",
    severity: "should-fix",
    title: "Session cookie lacks HttpOnly",
    file_path: "src/auth/session.ts",
    line: 88,
    body: "The refresh cookie is set with secure only.",
    review_round: 2,
  },
  {
    finding_id: "f-3",
    severity: "nit",
    title: "Rename tmp to pending",
    file_path: "",
    line: null,
    body: "The variable holds the pending redirect target.",
    review_round: null,
  },
];

/** Newest first, as the store orders them: the first row is the latest verdict. */
export const REVIEWS: PullRequestReview[] = [
  {
    verdict: "needs fixes",
    model: "kimi-for-coding",
    provider: "openrouter",
    reviewed_at: "2026-11-01 08:00:00",
    head_sha: "aaa111bbb222",
    round: 2,
    duration_ms: 65_000,
    severity_counts: { "must-fix": 1, nit: 1 },
  },
  {
    verdict: "ship it",
    model: "claude-sonnet-4.5",
    provider: "",
    reviewed_at: "2026-10-30 08:00:00",
    head_sha: "f00d12c1",
    round: 1,
    duration_ms: null,
    severity_counts: { nit: 1 },
  },
];

export const FAILURES: PullRequestFailure[] = [
  {
    stage: "sandbox",
    error: "exit 1: <script>alert(1)</script>",
    message: null,
    error_code: null,
    track_id: null,
    created_at: "2026-10-31 23:00:00",
    token_total: null,
    cost_usd: null,
    rp: null,
  },
];

/** Every section's first page — the detail head's counts follow these totals. */
export type RecordPages = { [K in RecordSection]: RecordPage<RecordPageItems[K]> };

export const RECORDS: RecordPages = {
  findings: page(FINDINGS),
  reviews: page(REVIEWS),
  failures: page(FAILURES),
};

/** The fixture PR's own must-fix tally, as its head counts it. */
export const MUST_FIX = FINDINGS.filter((finding) => finding.severity === "must-fix").length;

const LATEST_REVIEW: PullRequestLatestReview | null = (() => {
  const newest = REVIEWS[0];
  if (newest === undefined) return null;
  const { verdict, model, provider, reviewed_at, head_sha } = newest;
  return { verdict, model, provider, reviewed_at, head_sha };
})();

/** The detail head for `RECORDS`: the same PR, its totals derived from the pages. */
export const DETAIL: PullRequestDetailPayload = {
  pull_request: {
    ...ROW_HEAD,
    number: 133,
    title: "Fix the login flow",
    state: "merged",
  },
  counts: {
    findings: FINDINGS.length,
    reviews: REVIEWS.length,
    failures: FAILURES.length,
    must_fix: MUST_FIX,
  },
  latest_review: LATEST_REVIEW,
};

/** A head and the pages it describes, as both mount helpers take them.
 * `pages.failures` is the ALL-HISTORY page (`scope=all`); `headFailures` is
 * the head-scope page the bare failures read serves and the only total the
 * head's failure count may claim. */
export type DetailScene = {
  detail: PullRequestDetailPayload;
  pages: RecordPages;
  headFailures: RecordPage<PullRequestFailure>;
};

/**
 * A detail scene: `over` replaces a family's page — plus `headFailures`, the
 * failures page the head scope answers while `pages.failures` stays the
 * all-history page — and every count follows the supplied totals, so a
 * scene's head can never claim more records than the stub will serve.
 * `latest` overrides the head's newest review (the headline's only source),
 * leaving the section pages untouched.
 *
 * The findings count and the must-fix tally are both facts about the WHOLE
 * family, so both come from the scene's findings page: the count is the page's
 * authoritative `total`, and the tally defaults to that same page's must-fix
 * rows only while the page IS the family (`items.length === total`), so a
 * scene whose page holds only may-fix/nit rows claims none. A windowed page —
 * a later page, a filtered window, a shrunken page — states no family tally,
 * and `mustFix` is then REQUIRED: the default would pair a family total with a
 * window's row count. A windowed scene without one throws; an explicit `0`
 * stays `0`. Callers keep it within the scene's findings total — a PR with no
 * finding cannot claim a must-fix one — and the fixture does not enforce that:
 * a clamp here would silently rewrite the stated fact and make the head agree
 * with whichever page the test loaded.
 */
export function scene(
  over: Partial<RecordPages> & { headFailures?: RecordPage<PullRequestFailure> } = {},
  row: Partial<PullRequestHead> = {},
  latest: Partial<PullRequestLatestReview> | null = DETAIL.latest_review,
  mustFix?: number,
): DetailScene {
  const { headFailures, ...sectionPages } = over;
  const pages: RecordPages = { ...RECORDS, ...sectionPages };
  const failures = headFailures ?? pages.failures;
  const findings = pages.findings;
  if (mustFix === undefined && findings.items.length !== findings.total) {
    throw new Error(
      "scene(): the findings page is a window, not the whole family — state its mustFix tally explicitly",
    );
  }
  const base = DETAIL.latest_review;
  return {
    detail: {
      pull_request: { ...DETAIL.pull_request, ...row },
      counts: {
        findings: findings.total,
        reviews: pages.reviews.total,
        failures: failures.total,
        must_fix:
          mustFix ?? findings.items.filter((finding) => finding.severity === MUST_FIX_SEVERITY).length,
      },
      latest_review: latest === null || base === null ? null : { ...base, ...latest },
    },
    pages,
    headFailures: failures,
  };
}

/** Static props for the pure view: every section loaded at `pages`' window + filter. */
export function recordsOf(pages: RecordPages = RECORDS, offset = 0, severity = ""): RecordSections {
  const section = <K extends RecordSection>(page: RecordPage<RecordPageItems[K]>): SectionState<K> => ({
    offset,
    severity,
    status: "ok",
    page,
    newest: offset === 0 && severity === "" ? page : null,
  });
  return {
    findings: section(pages.findings),
    reviews: section(pages.reviews),
    failures: section(pages.failures),
  };
}

export const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/**
 * One press as the browser performs it: pointerdown, mousedown, pointerup,
 * mouseup, then click — the sequence a Radix trigger's pointer listeners and a
 * plain button's click both act on — followed by a flush so the state the
 * press caused has settled. Shared by every mounted suite, so none of them
 * spells this sequence again.
 */
export async function press(win: Window, target: Element | null | undefined): Promise<void> {
  const pointer = (type: string) =>
    new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0 }) as unknown as Event;
  const mouse = (type: string) =>
    new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }) as unknown as Event;
  await act(async () => {
    target?.dispatchEvent(pointer("pointerdown"));
    target?.dispatchEvent(mouse("mousedown"));
    target?.dispatchEvent(pointer("pointerup"));
    target?.dispatchEvent(mouse("mouseup"));
    target?.dispatchEvent(mouse("click"));
  });
  await act(async () => {});
}

/**
 * Mount one element on its own window with a settled render, and hand back the
 * container plus that window. Teardown unmounts and restores the DOM in one
 * call; a `fetch` stub passed here is installed before the mount and restored
 * on the way out, including when the mount throws.
 */
export async function mountView(
  element: ReactElement,
  { fetch: fetchImpl = globalThis.fetch, url = "http://localhost/dashboard/apps/1" }: { fetch?: typeof globalThis.fetch; url?: string } = {},
) {
  const { win, cleanup } = installDom(url);
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  const container = host as unknown as HTMLElement;
  const root = createRoot(container as unknown as Element);
  let mounted = true;
  try {
    await act(async () => root.render(element));
    for (let flush = 0; flush < 3; flush += 1) await act(async () => {});
  } catch (error) {
    mounted = false;
    globalThis.fetch = realFetch;
    cleanup();
    throw error;
  }
  return {
    container,
    win,
    unmount: async () => {
      if (!mounted) return;
      mounted = false;
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

/**
 * A fetch stub for the detail host: the head read answers that TARGET's
 * `detail`, and each record read pages that target's family — `offset`/`limit` slice its
 * rows and `severity` filters findings, and the failures read answers its
 * `scope`: `all` pages `pages.failures`, absent/`head` pages `headFailures`,
 * anything else the route's own `invalid scope` 400 — so a mounted test sees
 * a real page
 * swap. `sceneFor` receives the target id the URL names (or "" for the
 * workspace scope), so one stub can serve different targets. Every request is
 * recorded for the "one read per switch"
 * assertions. A read outside those families (the head and the three record
 * sections) is refused, naming the URL: no head payload stands in for a read
 * the API never answered.
 *
 * The `severity` semantics are the route's own (`isFindingSeverity` in
 * `src/contracts/finding-severity.ts`, which `src/dashboard/index.ts` guards
 * with): empty or absent is no filter, a spelling outside the merge-class
 * vocabulary is the documented 400 — a stub that answered an unknown spelling
 * with an empty 200 would let a mounted test believe in a contract the API does
 * not have, and a hand copy of the vocabulary would answer a set the route no
 * longer enforces. `unclassified=1` is the filter's complement (the catch-all
 * bucket), refused when combined with `severity` exactly as the route refuses
 * it. The failures `scope` is likewise the route's own vocabulary (`""`,
 * `head`, `all`); `headFailures` models the head-scope page a scoped scene
 * states.
 */
export function detailFetch(sceneFor: (targetId: string) => DetailScene): { fetch: typeof globalThis.fetch; fetches: string[] } {
  const fetches: string[] = [];
  const impl = (async (input: unknown) => {
    const url = new URL(String(input), "http://localhost");
    fetches.push(url.pathname + url.search);
    const sceneValue = sceneFor(/\/targets\/([^/]+)\//.exec(url.pathname)?.[1] ?? "");
    const severity = url.searchParams.get("severity") ?? "";
    const unclassified = url.searchParams.get("unclassified") === "1";
    for (const section of ["findings", "reviews", "failures"] as const) {
      if (!url.pathname.endsWith(`/${section}`)) continue;
      if (section === "findings" && severity !== "" && !isFindingSeverity(severity)) {
        return jsonResponse({ error: "invalid severity" }, 400);
      }
      if (section === "findings" && unclassified && severity !== "") {
        return jsonResponse({ error: "invalid filter" }, 400);
      }
      const scopeParam = url.searchParams.get("scope") ?? "";
      const failuresPage =
        scopeParam === "" || scopeParam === "head"
          ? sceneValue.headFailures
          : scopeParam === "all"
            ? sceneValue.pages.failures
            : null;
      if (section === "failures" && failuresPage === null) {
        return jsonResponse({ error: "invalid scope" }, 400);
      }
      const rows =
        section === "findings"
          ? sceneValue.pages.findings.items.filter((finding) =>
              unclassified
                ? !isFindingSeverity(finding.severity)
                : severity === "" || finding.severity === severity,
            )
          : section === "reviews"
            ? sceneValue.pages.reviews.items
            : failuresPage!.items;
      const sectionPage = section === "failures" ? failuresPage! : sceneValue.pages[section];
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "10");
      const applied = Math.min(limit, sectionPage.limit ?? limit);
      const filtered = section === "findings" && (severity !== "" || unclassified);
      return jsonResponse({
        items: rows.slice(offset, offset + applied),
        total: filtered ? rows.length : sectionPage.total,
        limit: applied,
      });
    }
    if (/\/api\/(?:targets\/[^/]+\/)?pull-requests\/[^/]+\/[^/]+\/\d+\/feedback$/.test(url.pathname)) {
      return jsonResponse({ items: [] });
    }
    if (/\/api\/(?:targets\/[^/]+\/)?pull-requests\/[^/]+\/[^/]+\/\d+$/.test(url.pathname)) {
      return jsonResponse(sceneValue.detail);
    }
    throw new Error(`detailFetch: unhandled URL ${url.pathname}${url.search}`);
  }) as unknown as typeof fetch;
  return { fetch: impl, fetches };
}

/**
 * Mount the detail FACE (host + view) over a scene, optionally inside a
 * wrapper (StrictMode), and hand back the container, the window the clipboard
 * stubs hang off, and every request the reads issued. `fetch` replaces the
 * scene stub for a test that must hold a read open and watch the frame it
 * leaves on screen; the returned `fetches` still records every request.
 */
export async function mountDetailView(
  sceneValue: DetailScene,
  wrap?: (view: ReactElement) => ReactElement,
  {
    fetch: fetchImpl,
    detailProps,
    url,
  }: { fetch?: typeof globalThis.fetch; detailProps?: Record<string, unknown>; url?: string } = {},
) {
  const stub = detailFetch(() => sceneValue);
  const fetches: string[] = [];
  const reader = fetchImpl ?? stub.fetch;
  const recording = ((input: RequestInfo | URL, init?: RequestInit) => {
    fetches.push(String(input));
    return reader(input, init);
  }) as typeof globalThis.fetch;
  const pr = sceneValue.detail.pull_request;
  const view = createElement(PullRequestDetail, {
    locale: "en",
    scope: { kind: "target", targetId: "1" },
    prKey: `${pr.owner}/${pr.repo}/${pr.number}`,
    prRef: { owner: pr.owner, repo: pr.repo, number: pr.number },
    onBack: () => {},
    ...detailProps,
  } as ComponentProps<typeof PullRequestDetail>);
  const mounted = await mountView(wrap === undefined ? view : wrap(view), { fetch: recording, ...(url === undefined ? {} : { url }) });
  return { ...mounted, fetches };
}

export const QUOTA_PLAN_REFUSAL_REASON =
  "the workspace's Credits are exhausted; a workspace admin can top up Credits or manage billing in Mstar Inspector";
export const QUOTA_BOT_REFUSAL_REASON =
  "the shared review bot that reviews this repository has used up this month's allowance for this workspace";

/**
 * Real persisted quota refusal row: both plan and bot refusals share
 * `stage: "quota"` and `error_code: "review.delivery.quota_exhausted"`, and
 * differ in the persisted `error` delivery sentence (worker `skippedByDelivery`).
 */
export function quotaRefusalFailure(
  kind: "plan" | "bot",
  overrides: Partial<PullRequestFailure> = {},
): PullRequestFailure {
  const reason = kind === "plan" ? QUOTA_PLAN_REFUSAL_REASON : QUOTA_BOT_REFUSAL_REASON;
  return {
    stage: "quota",
    error: `Review was skipped for this head: ${reason}. No review was published.`,
    message: "Review delivery stopped at the workspace quota.",
    error_code: "review.delivery.quota_exhausted",
    track_id: "octocat/hello-world#7@abc1234",
    created_at: "2026-12-20T10:00:00.000Z",
    ...overrides,
  } as PullRequestFailure;
}

/**
 * Mount the tab with every fetch gated until the test resolves it by URL
 * suffix, so a transition frame is observable instead of raced. The mount of
 * `initialPr` is the helper's own first act; teardown restores `fetch` and the
 * DOM in one call. `switchTarget` moves the SAME tab instance to another
 * target, the way the repository page does when the route's target changes in
 * place.
 *
 * A detail's record sections are NOT gated: they are an implementation of the
 * face under test, and a pending section read would hold the transition frame
 * the tests assert. They answer an empty page at once and stay out of
 * `fetches`, whose counts are about the list/head reads.
 */
export async function mountTabWithGatedFetch(initialPr: string, scopeKind: "target" | "workspace" = "target") {
  type Gate = { url: string; promise: Promise<Response>; resolve: (response: Response) => void };
  const gates: Gate[] = [];
  const fetches: string[] = [];
  const gatedFetch = (async (input: unknown) => {
    const url = String(input);
    if (/\/(findings|reviews|failures)\?/.test(url) || /\/pull-requests\/[^/]+\/[^/]+\/\d+\/feedback$/.test(url)) {
      return jsonResponse({ items: [], total: 0 });
    }
    fetches.push(url);
    const gate: Gate = { url, ...Promise.withResolvers<Response>() };
    gates.push(gate);
    return gate.promise;
  }) as unknown as typeof fetch;
  const resolve = (suffix: string, response: Response) => {
    const gate = [...gates].reverse().find((candidate) => candidate.url.endsWith(suffix));
    if (gate === undefined) throw new Error(`no fetch issued for ${suffix}`);
    gates.splice(gates.indexOf(gate), 1);
    gate.resolve(response);
  };
  let setSearch: (next: (previous: AppDetailSearch) => AppDetailSearch) => void = () => {};
  let setTarget: (next: string) => void = () => {};
  function Harness() {
    const [search, set] = useState<AppDetailSearch>({
      tab: "settings",
      window: "30",
      repo: "",
      pr: initialPr,
    });
    const [targetId, setTargetId] = useState("1");
    setSearch = set;
    setTarget = setTargetId;
    return createElement(AppPullRequestsTab, {
      locale: "en",
      scope: scopeKind === "workspace" ? { kind: "workspace" } : { kind: "target", targetId },
      search,
      onSearch: set,
    });
  }
  const mounted = await mountView(createElement(Harness), { fetch: gatedFetch });
  return {
    ...mounted,
    fetches,
    text: () => mounted.container.textContent ?? "",
    rerender: async (pr: string) => {
      await act(async () => setSearch((previous) => ({ ...previous, pr })));
      await act(async () => {});
    },
    switchTarget: async (targetId: string) => {
      await act(async () => setTarget(targetId));
      await act(async () => {});
    },
    resolve,
  };
}

/**
 * Mount the TAB over per-target detail scenes, then move it to another target
 * in place — the repository page's own target change with the PR retained. The
 * tab is the detail host's call site, so what a target switch does to the open
 * PR's head and section pages is what this mount observes; `sceneFor` is asked
 * for the target the request names, and every request is recorded.
 */
export async function mountTabAcrossTargets(
  initialPr: string,
  sceneFor: (targetId: string) => DetailScene,
) {
  const stub = detailFetch(sceneFor);
  let setTarget: (next: string) => void = () => {};
  function Harness() {
    const [search, setSearch] = useState<AppDetailSearch>({
      tab: "settings",
      window: "30",
      repo: "",
      pr: initialPr,
    });
    const [targetId, setTargetId] = useState("1");
    setTarget = setTargetId;
    return createElement(AppPullRequestsTab, {
      locale: "en",
      scope: { kind: "target", targetId },
      search,
      onSearch: setSearch,
    });
  }
  const mounted = await mountView(createElement(Harness), { fetch: stub.fetch });
  return {
    ...mounted,
    fetches: stub.fetches,
    text: () => mounted.container.textContent ?? "",
    switchTarget: async (targetId: string) => {
      await act(async () => setTarget(targetId));
      await act(async () => {});
    },
  };
}

/**
 * One record-section page. `total` is AUTHORITATIVE, never derived: the head's
 * counts and the mounted stub's section reads both follow it, so a scene can
 * state a total its window does not reach (a head of 20 findings over an empty
 * page) — the shape a shrunk page or a stale offset produces.
 */
export function page<T>(items: T[], total = items.length): RecordPage<T> {
  return { items, total, dropped: 0 };
}
