import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { t, type DictionaryKey, type Locale } from "../../src/i18n";
import { FAILURE_SUMMARIES } from "../../src/contracts/failure-codes";
import { formatRelativeTime } from "../../src/spa/relative-time";
import {
  CATCH_ALL_SEVERITY,
  githubCommitUrl,
  githubPullRequestUrl,
  githubRepoUrl,
  parsePullRequestDetail,
  parseRecordPage,
  scopedPullRequestDetailUrl,
  scopedPullRequestRecordsUrl,
  type PullRequestDetail,
  type PullRequestLatestReview,
  type PullRequestHead,
  type PullRequestReview,
} from "../../src/spa/pages/data";
import {
  PullRequestDetail as PullRequestDetailFace,
  PullRequestDetailView,
} from "../../src/spa/pages/PullRequestDetail";
import { defaultFamily, formatReviewDuration, recordId, reviewAttribution } from "../../src/spa/pages/pullRequestDetailModel";
import { withMarkup } from "./dom";
import {
  DETAIL,
  FAILURES,
  FINDINGS,
  MUST_FIX,
  RECORDS,
  REVIEWS,
  ROW_HEAD,
  mountDetailView,
  page,
  recordsOf,
  scene,
  type RecordPages,
} from "./pull-request-fixtures";

const render = (detail: PullRequestDetail, records = recordsOf(), locale: Locale = "en") =>
  renderToStaticMarkup(
    createElement(PullRequestDetailView, {
      locale,
      detail,
      records,
      onEnsureSection: () => {},
      onLoadPage: () => {},
    }),
  );

const face = (
  over: Partial<RecordPages> = {},
  row: Partial<PullRequestHead> = {},
  latest: Partial<PullRequestLatestReview> | null = DETAIL.latest_review,
  mustFix?: number,
) => {
  const built = scene(over, row, latest, mustFix);
  return render(built.detail, recordsOf(built.pages));
};

// note: The read callback is synchronous by type: `withMarkup` closes its window as
// soon as the read returns, so an async read would resolve against a closed
// document. A promise-returning read is a compile error, pinned here.
// @ts-expect-error — an async read is rejected by the helper's signature.
const asyncReadIsRejected = () => withMarkup("<p></p>", async () => "late");
void asyncReadIsRejected;

describe("pull request detail data plane (pure helpers)", () => {
  test("the detail URL builder encodes owner/repo so a value cannot break out of the path family", () => {
    const target = { kind: "target", targetId: "1" } as const;
    expect(scopedPullRequestDetailUrl("/dashboard", target, { owner: "acme", repo: "web", number: 42 })).toBe(
      "/dashboard/api/targets/1/pull-requests/acme/web/42",
    );
    expect(
      scopedPullRequestDetailUrl("/dashboard", target, { owner: "a/b", repo: "settings?x", number: 42 }),
    ).toBe("/dashboard/api/targets/1/pull-requests/a%2Fb/settings%3Fx/42");
    expect(
      scopedPullRequestDetailUrl("/dashboard", { kind: "workspace" }, { owner: "acme", repo: "web", number: 42 }),
    ).toBe("/dashboard/api/pull-requests/acme/web/42");
  });

  test("the record URL carries the page window, and severity only for findings", () => {
    const target = { kind: "target", targetId: "1" } as const;
    const ref = { owner: "acme", repo: "web", number: 42 } as const;
    expect(
      scopedPullRequestRecordsUrl("/dashboard", target, ref, "findings", {
        offset: 20,
        limit: 10,
        severity: "must-fix",
      }),
    ).toBe("/dashboard/api/targets/1/pull-requests/acme/web/42/findings?offset=20&limit=10&severity=must-fix");
    expect(
      scopedPullRequestRecordsUrl("/dashboard", target, ref, "findings", {
        offset: 0,
        limit: 10,
        severity: "a&b",
      }),
    ).toBe("/dashboard/api/targets/1/pull-requests/acme/web/42/findings?offset=0&limit=10&severity=a%26b");
    expect(
      scopedPullRequestRecordsUrl("/dashboard", target, ref, "reviews", {
        offset: 0,
        limit: 10,
        severity: "",
      }),
    ).toBe("/dashboard/api/targets/1/pull-requests/acme/web/42/reviews?offset=0&limit=10");
    expect(
      scopedPullRequestRecordsUrl("/dashboard", target, ref, "findings", {
        offset: 0,
        limit: 10,
        severity: CATCH_ALL_SEVERITY,
      }),
    ).toBe("/dashboard/api/targets/1/pull-requests/acme/web/42/findings?offset=0&limit=10&unclassified=1");
    expect(
      scopedPullRequestRecordsUrl("/dashboard", { kind: "workspace" }, ref, "reviews", {
        offset: 0,
        limit: 10,
      }),
    ).toBe("/dashboard/api/pull-requests/acme/web/42/reviews?offset=0&limit=10");
  });

  test("the GitHub builders encode each segment and cannot escape the path", () => {
    expect(githubRepoUrl("acme", "web")).toBe("https://github.com/acme/web");
    expect(githubRepoUrl("a/b", "x?y#z")).toBe("https://github.com/a%2Fb/x%3Fy%23z");
    expect(githubPullRequestUrl("acme", "web", 42)).toBe("https://github.com/acme/web/pull/42");
    expect(githubPullRequestUrl("a/b", "x?y", 7)).toBe("https://github.com/a%2Fb/x%3Fy/pull/7");
    expect(githubCommitUrl("acme", "web", "aaa111b")).toBe("https://github.com/acme/web/commit/aaa111b");
    expect(githubCommitUrl("a/b", "x?y", "sha/with?chars#")).toBe(
      "https://github.com/a%2Fb/x%3Fy/commit/sha%2Fwith%3Fchars%23",
    );
  });

  test("the detail parser keeps the envelope strict; a page drops drifted entries", () => {
    expect(parsePullRequestDetail(DETAIL)).toEqual(DETAIL);
    expect(parsePullRequestDetail({ ...DETAIL, counts: { ...DETAIL.counts, findings: null } })).toBeNull();
    expect(parsePullRequestDetail({ ...DETAIL, counts: { ...DETAIL.counts, reviews: Number.NaN } })).toBeNull();
    expect(parsePullRequestDetail({ ...DETAIL, counts: undefined })).toBeNull();
    expect(
      parsePullRequestDetail({ ...DETAIL, pull_request: { ...DETAIL.pull_request, owner: null } }),
    ).toBeNull();
    expect(parsePullRequestDetail(null)).toBeNull();
    expect(parsePullRequestDetail({ ...DETAIL, latest_review: null })?.latest_review).toBeNull();
    expect(parsePullRequestDetail({ ...DETAIL, latest_review: { verdict: "ship it" } })?.latest_review).toBeNull();

    expect(parseRecordPage("failures", { items: [{ stage: 1 }], total: 1 })).toEqual({
      items: [],
      total: 1,
      dropped: 1,
    });
    expect(
      parseRecordPage("findings", { items: [{ ...FINDINGS[0], line: "42" }], total: 1 })?.items,
    ).toEqual([]);
    expect(parseRecordPage("reviews", { items: [], total: 0, limit: 50 })?.limit).toBe(50);
    expect(parseRecordPage("reviews", { items: [], total: 0 })?.limit).toBeUndefined();
    expect(parseRecordPage("reviews", { items: [], total: Number.NaN })).toBeNull();
    expect(parseRecordPage("reviews", { total: 1 })).toBeNull();
    expect(parseRecordPage("reviews", null)).toBeNull();
  });

  test("a round's wall clock reads in seconds under a minute and as m/s above it", () => {
    expect(formatReviewDuration("en", 12_400)).toBe(
      t("en", "pullRequests.reviewDurationSeconds", { seconds: 12 }),
    );
    expect(formatReviewDuration("en", 65_000)).toBe(
      t("en", "pullRequests.reviewDurationMinutes", { minutes: 1, seconds: 5 }),
    );
    expect(formatReviewDuration("zh_CN", 65_000)).toBe(
      t("zh_CN", "pullRequests.reviewDurationMinutes", { minutes: 1, seconds: 5 }),
    );
  });

  test("an absent must_fix tally degrades to zero; a malformed one fails; the opening family is records-first", () => {
    const { must_fix: _omitted, ...withoutTally } = DETAIL.counts;
    expect(parsePullRequestDetail({ ...DETAIL, counts: withoutTally })?.counts.must_fix).toBe(0);
    expect(parsePullRequestDetail({ ...DETAIL, counts: { ...DETAIL.counts, must_fix: null } })).toBeNull();
    expect(parsePullRequestDetail({ ...DETAIL, counts: { ...DETAIL.counts, must_fix: Number.NaN } })).toBeNull();
    expect(defaultFamily({ findings: 3, reviews: 2, failures: 1, must_fix: 1 })).toBe("findings");
    expect(defaultFamily({ findings: 0, reviews: 2, failures: 1, must_fix: 0 })).toBe("failures");
    expect(defaultFamily({ findings: 0, reviews: 0, failures: 0, must_fix: 0 })).toBe("reviews");
    expect(defaultFamily({ findings: 0, reviews: 2, failures: 0, must_fix: 0 })).toBe("reviews");
  });

  test("a scene reads its findings count and tally from one page, and a windowed page must state the tally", () => {
    const mayFixOnly = scene({ findings: page(FINDINGS.filter((finding) => finding.severity !== "must-fix")) });
    expect(mayFixOnly.detail.counts).toMatchObject({ findings: 2, must_fix: 0 });
    expect(() => scene({ findings: page(FINDINGS.slice(0, 2), 25) })).toThrow(/mustFix/);
    const stated = scene({ findings: page(FINDINGS.slice(0, 2), 25) }, {}, DETAIL.latest_review, MUST_FIX);
    expect(stated.detail.counts).toMatchObject({ findings: 25, must_fix: MUST_FIX });
  });

  test("a review with provider null parses without a null leak, and the retired numeric total no longer gates the row", async () => {
    const reviews = parseRecordPage("reviews", {
      items: [
        {
          ...REVIEWS[0],
          verdict: null,
          model: null,
          provider: null,
          severity_counts: JSON.stringify(REVIEWS[0]!.severity_counts),
        },
      ],
      total: 1,
    });
    const findings = parseRecordPage("findings", {
      items: [{ ...FINDINGS[0], title: null, file_path: null, body: null }],
      total: 1,
    });
    expect(reviews?.items[0]).toEqual({
      verdict: "",
      model: "",
      provider: "",
      reviewed_at: "2026-11-01 08:00:00",
      head_sha: "aaa111bbb222",
      round: 2,
      duration_ms: 65_000,
      severity_counts: { "must-fix": 1, nit: 1 },
    });
    expect(findings?.items[0]).toEqual({
      finding_id: "f-1",
      severity: "must-fix",
      title: "",
      file_path: "",
      line: 42,
      body: "",
      review_round: 1,
    });
    for (const severity_counts of [undefined, "", "{not json}", "[1,2]", '{"a":"1"}']) {
      const degraded = parseRecordPage("reviews", { items: [{ ...REVIEWS[0], severity_counts }], total: 1 });
      expect(degraded?.items[0]?.severity_counts).toEqual({});
    }
    const legacyRound = parseRecordPage("reviews", {
      items: [{ ...REVIEWS[0], round: "2", duration_ms: -1 }],
      total: 1,
    })?.items[0];
    expect(legacyRound).toMatchObject({ round: null, duration_ms: null });
    const zeroRound = parseRecordPage("reviews", {
      items: [{ ...REVIEWS[0], round: 0 }],
      total: 1,
    })?.items[0];
    expect(zeroRound?.round).toBeNull();
    const wireTally = JSON.stringify(REVIEWS[0]!.severity_counts);
    for (const row of [
      { ...REVIEWS[0], findings: undefined, severity_counts: wireTally },
      { ...REVIEWS[0], findings: "2", severity_counts: wireTally },
    ]) {
      const accepted = parseRecordPage("reviews", { items: [row], total: 1 });
      expect(accepted?.items).toHaveLength(1);
      expect(accepted?.items[0]?.severity_counts).toEqual({ "must-fix": 1, nit: 1 });
    }
    const tallies = parseRecordPage("reviews", {
      items: [
        { ...REVIEWS[0], severity_counts: "" },
        { ...REVIEWS[0], severity_counts: '{"nit":1}' },
        { ...REVIEWS[0], severity_counts: '{"should-fix":2,"must-fix":1,"nit":0,"unknown":9}' },
      ],
      total: 3,
    });
    expect(tallies?.items.map((review) => review.severity_counts)).toEqual([
      {},
      { nit: 1 },
      { "should-fix": 2, "must-fix": 1, nit: 0, unknown: 9 },
    ]);
    const tallyMarkup = render(
      { ...DETAIL, counts: { ...DETAIL.counts, findings: 0, reviews: 3, failures: 0, must_fix: 0 } },
      recordsOf({ ...RECORDS, findings: page([]), failures: page([]), reviews: tallies ?? page([]) }),
    );
    const classLines = await withMarkup(tallyMarkup, (container) =>
      [...container.querySelectorAll('[data-slot="review-counts"]')].map((line) => line.textContent ?? ""),
    );
    expect(classLines).toEqual([
      "needs fixes",
      `needs fixes ${t("en", "pullRequests.severityNit")} 1`,
      `needs fixes ${t("en", "pullRequests.severityMustFix")} 1 ${t("en", "pullRequests.severityShouldFix")} 2 ${t("en", "pullRequests.severityOther")} 9`,
    ]);
    const legacyFinding = parseRecordPage("findings", {
      items: [{ ...FINDINGS[0], review_round: 1.5 }],
      total: 1,
    })?.items[0];
    expect(legacyFinding?.review_round).toBeNull();
    const zeroFindingRound = parseRecordPage("findings", {
      items: [{ ...FINDINGS[0], review_round: 0 }],
      total: 1,
    })?.items[0];
    expect(zeroFindingRound?.review_round).toBeNull();
    const [headReview] = reviews?.items ?? [];
    const detail: PullRequestDetail = {
      ...DETAIL,
      counts: { ...DETAIL.counts, reviews: 1, findings: 1 },
      latest_review:
        headReview === undefined
          ? null
          : {
              verdict: headReview.verdict,
              model: headReview.model,
              provider: headReview.provider,
              reviewed_at: headReview.reviewed_at,
              head_sha: headReview.head_sha,
            },
    };
    const markup = render(
      detail,
      recordsOf({ ...RECORDS, reviews: reviews ?? page([]), findings: findings ?? page([]) }),
    );
    await withMarkup(markup, (container) => {
      const meta = container.querySelector('[data-slot="pr-meta"]');
      expect(meta?.textContent ?? "").not.toContain(t("en", "pullRequests.latestReview"));
      const finding = container.querySelector('[data-slot="finding"]');
      expect(finding, "the coerced finding row renders").not.toBeNull();
      expect(finding?.textContent ?? "").not.toContain(":42");
      expect(finding?.textContent ?? "").not.toContain("null");
    });
  });
});

describe("pull request detail face (static SSR)", () => {
  const familyTabs = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLElement>('[role="tab"]')].map((tab) => ({
      selected: tab.getAttribute("aria-selected") === "true",
      name: tab.getAttribute("aria-label") ?? tab.textContent ?? "",
    }));

  test("family tab strip stays horizontally scrollable on narrow screens with underline line styling", async () => {
    await withMarkup(face(), (container) => {
      const list = container.querySelector('[data-slot="record-toolbar"] [role="tablist"]')!;
      expect(list).not.toBeNull();
      expect(list.className).toContain("min-w-0");
      expect(list.className).toContain("max-w-full");
      expect(list.className).toContain("overflow-x-auto");
      expect(list.getAttribute("data-variant")).toBe("line");
      expect(container.querySelector('[data-slot="record-toolbar"] [data-slot="copy-fix-prompt"]')).toBeNull();
      expect(container.querySelector('[data-slot="fix-prompt-options"]')).toBeNull();
    });
  });

  test("p1 .ph header carries #N title, single-line meta and right actionbar, with no MetricBand or aside", async () => {
    await withMarkup(face({}, { author_login: "mika", check_min_score: 75 }), (container) => {
      const header = container.querySelector("header")!;
      expect(header).not.toBeNull();
      const shaChip = header.querySelector('[data-slot="head-sha"]')!;
      const metaRow = shaChip.parentElement!;
      expect(metaRow.querySelector("a")?.textContent).toContain("acme/web");
      expect(metaRow.textContent).toContain(t("en", "pullRequests.state.merged"));
      expect(metaRow.querySelector('[data-slot="pr-author"]')?.textContent).toBe("@mika");
      expect(metaRow.querySelector('[data-slot="pr-updated"]')?.textContent).not.toBe("");
      expect(metaRow.querySelector('[data-slot="pr-meta"]')).toBeNull();
      expect(header.querySelector("h2")?.textContent).toBe("#133 Fix the login flow");

      const actionbar = header.querySelector('[data-slot="pr-detail-actionbar"]')!;
      expect(actionbar).not.toBeNull();
      const copyAction = actionbar.querySelector<HTMLButtonElement>('[data-slot="copy-fix-prompt"]')!;
      expect(copyAction).not.toBeNull();
      expect(copyAction.getAttribute("aria-label")).toBe(t("en", "pullRequests.fixPrompt.label"));
      expect(container.querySelector('[data-slot="metric-band"]')).toBeNull();
      expect(container.querySelector("aside")).toBeNull();
      expect(container.querySelector('[data-slot="score-gate-region"]')).not.toBeNull();
    });
    await withMarkup(face({ findings: page([]) }), (container) => {
      expect(container.querySelector('[data-slot="pr-detail-actionbar"]')).not.toBeNull();
      expect(container.querySelector('[data-slot="copy-fix-prompt"]')).toBeNull();
      expect(container.querySelector('[data-slot="pr-author"]')).toBeNull();
    });
  });

  test("single-column record layout omits the metric band and right-hand rail", async () => {
    await withMarkup(face(), (container) => {
      expect(container.querySelector('[data-slot="metric-band"]')).toBeNull();
      expect(container.querySelectorAll('[data-slot="metric"]')).toHaveLength(0);
      expect(container.querySelector("aside")).toBeNull();
      const layout = container.querySelector<HTMLElement>('[data-slot="record-layout"]')!;
      expect(layout.className).not.toContain("xl:flex-row");
      expect(layout.querySelector('[data-slot="record-main"]')).not.toBeNull();
      expect(layout.querySelector('[data-slot="record-list"]')).not.toBeNull();
    });
  });

  test("SSR renders finding selection checkboxes and Copy Fix Prompt (N) trigger label", async () => {
    await withMarkup(face(), (container) => {
      const boxes = [...container.querySelectorAll<HTMLInputElement>('[data-slot="finding-select"]')];
      expect(boxes).toHaveLength(FINDINGS.length);
      expect(boxes.map((box) => box.checked)).toEqual(FINDINGS.map(() => true));
      for (let i = 0; i < FINDINGS.length; i += 1) {
        expect(boxes[i]!.getAttribute("aria-label")).toContain(FINDINGS[i]!.title);
      }
      const trigger = container.querySelector<HTMLButtonElement>('[data-slot="copy-fix-prompt"]')!;
      expect(trigger.textContent).toContain(`Copy Fix Prompt (${FINDINGS.length})`);
    });
  });

  test("host actionbar combines the rerun panel and Copy Fix Prompt trigger in one bar", async () => {
    const { container, unmount } = await mountDetailView(scene());
    try {
      const bars = container.querySelectorAll('[data-slot="pr-detail-actionbar"]');
      expect(bars).toHaveLength(1);
      const bar = bars[0]!;
      expect(bar.querySelector('[data-slot="pr-rerun-panel"]')).not.toBeNull();
      expect(bar.querySelector('[data-slot="pr-rerun-action"] button')).not.toBeNull();
      expect(bar.querySelector('[data-slot="copy-fix-prompt"]')).not.toBeNull();
      expect(container.querySelectorAll('[data-slot="pr-rerun-panel"]')).toHaveLength(1);
    } finally {
      await unmount();
    }
  });

  const severityGroups = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLElement>('[data-slot="severity-group"]')].map((group) => ({
      severity: group.getAttribute("data-severity"),
      header: group.querySelector("h3")?.textContent ?? "",
      text: group.textContent ?? "",
    }));

  const familyDots = (container: HTMLElement): Record<string, boolean> =>
    Object.fromEntries(
      [...container.querySelectorAll<HTMLElement>('[role="tab"]')].map((tab) => [
        (tab.getAttribute("aria-label") ?? tab.textContent ?? "").replace(/\s*\(\d+\)$/, ""),
        tab.querySelector('[data-slot="family-dot"]') !== null,
      ]),
    );

  const reviewHead = (container: HTMLElement, round: number): string => {
    const label = t("en", "pullRequests.reviewRound", { round });
    const row = [...container.querySelectorAll<HTMLElement>("li")].find(
      (item) => item.querySelector('[data-slot="review-round"]')?.textContent === label,
    );
    expect(row, label).toBeDefined();
    return row?.querySelector<HTMLElement>('[data-slot="review-head"]')?.textContent ?? "";
  };

  const foldPairs = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLElement>("button[aria-expanded][aria-controls]")].map((control) => {
      const id = control.getAttribute("aria-controls") ?? "";
      return {
        expanded: control.getAttribute("aria-expanded") === "true",
        hidden: container.querySelector<HTMLElement>(`#${id}`)?.hidden,
      };
    });

  const failing = (over: Partial<RecordPages> = {}) =>
    face({ findings: page([]), reviews: page([]), ...over });

  test("the PR number and its repository link to GitHub with a safe target", async () => {
    const links = await withMarkup(face(), (container) =>
      [...container.querySelectorAll("a")].map((anchor) => ({
        href: anchor.getAttribute("href"),
        target: anchor.getAttribute("target"),
        rel: anchor.getAttribute("rel"),
        name: anchor.getAttribute("aria-label"),
        glyph: anchor.querySelector("svg") !== null,
        text: anchor.textContent ?? "",
      })),
    );
    expect(links).toEqual([
      {
        href: "https://github.com/acme/web/pull/133",
        target: "_blank",
        rel: "noopener noreferrer",
        name: t("en", "pullRequests.openOnGithub", { owner: "acme", repo: "web", number: 133 }),
        glyph: true,
        text: "acme/web",
      },
    ]);
  });

  test("the header meta names GitHub, head sha, author and time without aside facts", async () => {
    const markup = face({}, { author_login: "dana" });
    const read = await withMarkup(markup, (container) => ({
      chips: [...container.querySelectorAll<HTMLElement>('[data-slot="head-sha"]')].map(
        (chip) => chip.textContent ?? "",
      ),
      updated: container.querySelector('[data-slot="pr-updated"]')?.textContent ?? "",
      author: container.querySelector('[data-slot="pr-author"]')?.textContent ?? "",
    }));
    expect(markup).toContain("Fix the login flow");
    expect(markup).toContain("acme/web");
    expect(markup).toContain(t("en", "pullRequests.state.merged"));
    expect(read.chips).toEqual(["aaa111b"]);
    expect(read.author).toBe("@dana");
    expect(read.updated).not.toBe("");
    expect(markup).not.toContain('data-slot="pr-meta"');
    expect(markup).not.toContain(t("en", "pullRequests.firstSeen"));
    expect(markup).not.toContain(t("en", "pullRequests.lastSeen"));
    expect(
      await withMarkup(
        face(
          {
            reviews: page([
              {
                verdict: "needs fixes",
                model: "",
                provider: "",
                reviewed_at: "2026-11-01 08:00:00",
                head_sha: "aaa111b",
                round: 1,
                duration_ms: null,
                severity_counts: {},
              },
            ]),
          },
          {},
          { verdict: "needs fixes", reviewed_at: "2026-11-01 08:00:00", model: "", provider: "" },
        ),
        (container) => container.querySelector('[data-slot="pr-meta"]') !== null,
      ),
    ).toBe(false);
  });

  test("a review whose configured head IS the serving provider prints its name once", () => {
    const same = "commandcode/deepseek/deepseek-v4.1-flash";
    const attribution = reviewAttribution("en", { model: same, provider: same });
    expect(attribution.split(same).length - 1).toBe(1);
  });

  test("hero and review badges paint a verdict with the same semantic tone", async () => {
    const legacy = (verdict: string) =>
      face(
        {
          findings: page([]),
          failures: page([]),
          reviews: page([
            {
              verdict,
              model: "kimi-for-coding",
              provider: "openrouter",
              reviewed_at: "2026-11-01 08:00:00",
              head_sha: "aaa111bbb222",
              round: 1,
                duration_ms: null,
                severity_counts: {},
              },
          ]),
        },
        {},
        { verdict, reviewed_at: "2026-11-01 08:00:00" },
      );
    const read = async (markup: string) =>
      withMarkup(markup, (container) => ({
        hero: container
          .querySelector('[data-slot="verdict-summary"] [data-slot="status-badge"]')
          ?.getAttribute("data-tone"),
        badge: container
          .querySelector('[role="tabpanel"] [data-slot="status-badge"]')
          ?.getAttribute("data-tone"),
      }));
    expect(await read(legacy("approve"))).toEqual({ hero: "success", badge: "success" });
    expect(await read(legacy("request_changes"))).toEqual({ hero: "danger", badge: "danger" });
    expect(await read(legacy("looks fine"))).toEqual({ hero: "neutral", badge: "neutral" });
  });

  test("a findings count opens the findings family, grouped by severity", async () => {
    const markup = face();
    const read = await withMarkup(markup, (container) => ({
      tabs: familyTabs(container),
      counts: [...container.querySelectorAll<HTMLElement>('[role="tab"]')].map((tab) =>
        [...tab.querySelectorAll("span")].map((span) => span.textContent ?? "").join(""),
      ),
      groups: severityGroups(container).map(({ severity, header }) => ({ severity, header })),
    }));
    expect(read.tabs.map((tab) => tab.selected)).toEqual([true, false, false]);
    expect(read.tabs.map((tab) => tab.name)).toEqual([
      `${t("en", "pullRequests.findings")} (3)`,
      `${t("en", "pullRequests.reviews")} (2)`,
      `${t("en", "pullRequests.failures")} (1)`,
    ]);
    expect(read.counts).toEqual(["3", "2", "1"]);
    const pageCount = t("en", "pullRequests.groupPageCount", { count: 1 });
    expect(read.groups).toEqual([
      { severity: "must-fix", header: `${t("en", "pullRequests.severityMustFix")}${pageCount}` },
      { severity: "should-fix", header: `${t("en", "pullRequests.severityShouldFix")}${pageCount}` },
      { severity: "nit", header: `${t("en", "pullRequests.severityNit")}${pageCount}` },
    ]);
    expect(markup).toContain("Use a parameterized query");
    expect(markup).toContain("src/db.ts:42");
    expect(markup).toContain("Rename tmp to pending");
    expect(markup).not.toContain(":null");
  });

  test("a may-fix finding renders under its own group, between should-fix and nit", async () => {
    const markup = face({
      findings: page([
        {
          finding_id: "f-may",
          severity: "may-fix",
          title: "Consider a shared helper",
          file_path: "src/a.ts",
          line: 3,
          body: "Optional cleanup: the two branches repeat the same guard.",
          review_round: null,
        },
        {
          finding_id: "f-nit",
          severity: "nit",
          title: "Rename tmp to pending",
          file_path: "src/b.ts",
          line: 4,
          body: "Naming only.",
          review_round: null,
        },
      ]),
    });
    const groups = await withMarkup(markup, severityGroups);
    expect(groups.map((group) => group.severity)).toEqual(["may-fix", "nit"]);
    expect(groups[0]?.header).toBe(
      `${t("en", "pullRequests.severityMayFix")}${t("en", "pullRequests.groupPageCount", { count: 1 })}`,
    );
    expect(markup).toContain("Optional cleanup: the two branches repeat the same guard.");
  });

  test("the danger dot marks a PR with must-fix rows and a recorded failure, nothing else", async () => {
    const dots = async (over: Partial<RecordPages> = {}, mustFix?: number) =>
      withMarkup(face(over, {}, DETAIL.latest_review, mustFix), familyDots);
    const findingsLabel = t("en", "pullRequests.findings");
    const failuresLabel = t("en", "pullRequests.failures");
    const reviewsLabel = t("en", "pullRequests.reviews");

    expect(await dots()).toEqual({ [findingsLabel]: true, [reviewsLabel]: false, [failuresLabel]: true });
    expect(
      (await dots({ findings: page(FINDINGS.filter((finding) => finding.severity !== "must-fix")) }, 0))[
        findingsLabel
      ],
    ).toBe(false);
    expect(await dots({ findings: page([]) }, 0)).toEqual({
      [findingsLabel]: false,
      [reviewsLabel]: false,
      [failuresLabel]: true,
    });
    expect(await dots({ failures: page([]) })).toEqual({
      [findingsLabel]: true,
      [reviewsLabel]: false,
      [failuresLabel]: false,
    });
  });

  test("a filtered or paged findings view keeps the dot: the head's tally drives it", async () => {
    const built = scene();
    const filtered = recordsOf(
      { ...built.pages, findings: page(FINDINGS.filter((finding) => finding.severity === "nit")) },
      10,
      "nit",
    );
    const read = await withMarkup(render(built.detail, filtered), (container) => ({
      dots: familyDots(container),
      triggerCount: container.querySelectorAll<HTMLElement>('[role="tab"]')[0]?.textContent ?? "",
    }));
    expect(read.dots[t("en", "pullRequests.findings")]).toBe(true);
    expect(read.triggerCount).toContain("3");
  });

  test("an out-of-set severity lands in the `other` bucket, last, with its count", async () => {
    const outOfSet = [
      {
        finding_id: "f-4",
        severity: "blocker",
        title: "Drop the unsafe default",
        file_path: "",
        line: null,
        body: "The payload's severity is a free string; this one is outside the set.",
        review_round: null,
      },
      {
        finding_id: "f-5",
        severity: "blocker",
        title: "",
        file_path: "",
        line: null,
        body: "A second out-of-set finding, this one untitled.",
        review_round: null,
      },
    ];
    const withOther = page([
      ...FINDINGS,
      ...outOfSet,
      {
        finding_id: "f-6",
        severity: "may-fix",
        title: "Fold the duplicate guard",
        file_path: "",
        line: null,
        body: "The class the engine added; it buckets ahead of nit, before `other`.",
        review_round: null,
      },
    ]);
    const read = await withMarkup(face({ findings: withOther }), (container) => {
      const groups = severityGroups(container);
      const other = container.querySelector<HTMLElement>('[data-slot="severity-group"][data-severity="other"]');
      return {
        groups,
        other: other?.textContent ?? "",
        otherFolds: other === null ? [] : foldPairs(other),
        otherLabels:
          other === null
            ? []
            : [...other.querySelectorAll("button[aria-expanded][aria-label]")].map(
                (control) => control.getAttribute("aria-label") ?? "",
              ),
      };
    });
    expect(read.groups.map((group) => group.severity)).toEqual([
      "must-fix",
      "should-fix",
      "may-fix",
      "nit",
      "other",
    ]);
    expect(read.groups.at(-1)?.header).toBe(
      `${t("en", "pullRequests.severityOther")}${t("en", "pullRequests.groupPageCount", { count: 2 })}`,
    );
    expect(read.other).toContain("Drop the unsafe default");
    expect(read.other).toContain("this one untitled");
    expect(read.otherFolds).toEqual([
      { expanded: false, hidden: true },
      { expanded: false, hidden: true },
    ]);
    expect(read.otherLabels).toEqual([
      `${t("en", "pullRequests.showWhyFix")} — Drop the unsafe default · #1`,
      `${t("en", "pullRequests.showWhyFix")} — #2`,
    ]);

    const legacyOnly = face({ findings: page(outOfSet) }, {}, DETAIL.latest_review, 0);
    const legacyRead = await withMarkup(legacyOnly, (container) => ({
      selected: familyTabs(container).map((tab) => tab.selected),
      dots: familyDots(container),
      buckets: severityGroups(container).map((group) => group.severity),
    }));
    expect(legacyRead.selected).toEqual([true, false, false]);
    expect(legacyRead.dots[t("en", "pullRequests.findings")]).toBe(false);
    expect(legacyRead.buckets).toEqual(["other"]);
  });

  test("only the must-fix body opens; every other group starts folded", async () => {
    const markup = face();
    const { pairs, labels } = await withMarkup(markup, (container) => ({
      pairs: foldPairs(container),
      labels: [...container.querySelectorAll('[role="tabpanel"] li button[aria-expanded][aria-label]')].map(
        (control) => control.getAttribute("aria-label") ?? "",
      ),
    }));
    expect(pairs.map((pair) => pair.expanded)).toEqual([true, false, false]);
    expect(pairs.map((pair) => pair.hidden)).toEqual([false, true, true]);
    expect(markup).toContain("String interpolation reaches the SQL engine.");
    expect(markup).toContain("The refresh cookie is set with secure only.");
    expect(markup).toContain("The variable holds the pending redirect target.");
    expect(pairs.filter((pair) => pair.expanded)).toHaveLength(1);
    expect(pairs.filter((pair) => !pair.expanded)).toHaveLength(2);
    expect(labels).toEqual([
      `${t("en", "pullRequests.hideDetails")} — Use a parameterized query · #1`,
      `${t("en", "pullRequests.showWhyFix")} — Session cookie lacks HttpOnly · #1`,
      `${t("en", "pullRequests.showWhyFix")} — Rename tmp to pending · #1`,
    ]);
  });

  test("two findings sharing a title still have distinct fold names", async () => {
    const twin = face({
      findings: page([
        {
          finding_id: "f-1",
          severity: "must-fix",
          title: "Guard the write",
          file_path: "",
          line: null,
          body: "",
          review_round: null,
        },
        {
          finding_id: "f-2",
          severity: "must-fix",
          title: "Guard the write",
          file_path: "",
          line: null,
          body: "",
          review_round: null,
        },
      ]),
    });
    const labels = await withMarkup(twin, (container) =>
      [...container.querySelectorAll<HTMLElement>('[data-slot="finding"] button[aria-label]')].map(
        (control) => control.getAttribute("aria-label") ?? "",
      ),
    );
    expect(labels).toEqual([
      `${t("en", "pullRequests.hideDetails")} — Guard the write · #1`,
      `${t("en", "pullRequests.hideDetails")} — Guard the write · #2`,
    ]);
    expect(new Set(labels).size).toBe(2);
  });

  test("a toggle whose record carries no identity text falls back to its position", async () => {
    const untitled = face({
      findings: page([
        { finding_id: "f-1", severity: "must-fix", title: "", file_path: "", line: null, body: "", review_round: null },
        { finding_id: "f-2", severity: "should-fix", title: "", file_path: "", line: null, body: "", review_round: null },
      ]),
    });
    const findingLabels = await withMarkup(untitled, (container) =>
      [...container.querySelectorAll('[data-slot="finding"] button[aria-label]')].map(
        (control) => control.getAttribute("aria-label") ?? "",
      ),
    );
    expect(findingLabels).toEqual([
      `${t("en", "pullRequests.hideDetails")} — #1`,
      `${t("en", "pullRequests.showWhyFix")} — #1`,
    ]);
  });

  test("a should-fix finding alone opens the findings family", async () => {
    const markup = face(
      {
        findings: page([
          {
            finding_id: "f-2",
            severity: "should-fix",
            title: "Session cookie lacks HttpOnly",
            file_path: "src/auth/session.ts",
            line: 88,
            body: "The refresh cookie is set with secure only.",
            review_round: null,
          },
        ]),
      },
      {},
      DETAIL.latest_review,
      0,
    );
    expect((await withMarkup(markup, familyTabs)).map((tab) => tab.selected)).toEqual([true, false, false]);
    expect(markup).toContain("The refresh cookie is set with secure only.");
    expect(
      await withMarkup(markup, (container) =>
        container.querySelectorAll('[role="tab"]')[0]?.textContent ?? "",
      ),
    ).toContain("1");
  });

  test("an empty verdict reads as no verdict in the summary strip and no badge in the review row", async () => {
    const empty = face(
      {
        findings: page([]),
        failures: page([]),
        reviews: page([
          {
            verdict: "",
            model: "",
            provider: "openrouter",
            reviewed_at: "2026-11-01 08:00:00",
            head_sha: "aaa111b",
            round: 1,
            duration_ms: null,
            severity_counts: {},
          },
        ]),
      },
      {},
      { verdict: "", reviewed_at: "2026-11-01 08:00:00" },
    );
    const read = await withMarkup(empty, (container) => ({
      summaryText: container.querySelector('[data-slot="verdict-summary"]')?.textContent ?? "",
      badges: container.querySelectorAll('[role="tabpanel"] [data-slot="status-badge"]').length,
      head: reviewHead(container, 1),
      meta: container.querySelector('[data-slot="review-meta"]')?.textContent ?? "",
      counts: container.querySelector('[data-slot="review-counts"]')?.textContent ?? null,
    }));
    expect(read.summaryText).toContain(t("en", "pullRequests.noVerdict"));
    expect(read.badges).toBe(0);
    expect(read.head).not.toContain(" · ");
    expect(read.meta).toContain("openrouter");
    expect(read.counts).toBeNull();
  });

  test("a clean detail opens on the reviews family: two-line rows, commit links and per-class counts", async () => {
    const reviews = page<PullRequestReview>([
      {
        verdict: "ship it",
        model: "kimi-for-coding",
        provider: "openrouter",
        reviewed_at: "2026-11-01 09:00:00",
        head_sha: "aaa111b",
        round: 2,
        duration_ms: 65_000,
        severity_counts: { "must-fix": 2, nit: 1 },
      },
      {
        verdict: "ship it",
        model: "kimi-for-coding",
        provider: "",
        reviewed_at: "2026-10-30 09:00:00",
        head_sha: "bbb222c",
        round: 1,
        duration_ms: null,
        severity_counts: { nit: 1 },
      },
      {
        verdict: "ship it",
        model: "kimi-for-coding",
        provider: "",
        reviewed_at: "2026-10-29 09:00:00",
        head_sha: "ccc333d",
        round: null,
        duration_ms: null,
        severity_counts: {},
      },
    ]);
    const built = scene(
      { findings: page([]), failures: page([]), reviews },
      {},
      { verdict: "ship it", reviewed_at: "2026-11-01 09:00:00" },
    );
    const markup = render(built.detail, recordsOf(built.pages));
    const zhMarkup = render(built.detail, recordsOf(built.pages), "zh_CN");
    const read = await withMarkup(markup, (container) => ({
      selected: familyTabs(container).map((tab) => tab.selected),
      rows: [...container.querySelectorAll('[data-slot="review-head"]')].map((head) => {
        const row = head.closest("li")!;
        return {
          lines: row.querySelectorAll('[data-slot="review-head"], [data-slot="review-meta"]').length,
          head: head.textContent ?? "",
          meta: row.querySelector('[data-slot="review-meta"]')?.textContent ?? "",
          counts: row.querySelector('[data-slot="review-counts"]')?.textContent ?? null,
          timeInHead: head.textContent?.includes(formatRelativeTime("2026-11-01 09:00:00", "en")) ?? false,
          time: row.querySelector('[data-slot="review-time"]')?.textContent ?? null,
          timeBlock: row.querySelector('[data-slot="review-time"]') !== null,
          sha: (() => {
            const link = row.querySelector<HTMLElement>('[data-slot="head-sha"]');
            return link === null
              ? null
              : {
                  href: link.getAttribute("href"),
                  label: link.getAttribute("aria-label"),
                  text: link.textContent ?? "",
                };
          })(),
        };
      }),
      rounds: [...container.querySelectorAll('[data-slot="review-round"]')].map((chip) => chip.textContent ?? ""),
      durations: [...container.querySelectorAll('[data-slot="review-duration"]')].map((span) => {
        const text = span.textContent ?? "";
        return {
          text,
          title: span.getAttribute("title"),
          labels: text.split(t("en", "pullRequests.reviewDurationLabel")).length - 1,
        };
      }),
      foldControls: container.querySelectorAll('[role="tabpanel"] button[aria-expanded][aria-controls]').length,
      bodies: [...container.querySelectorAll('[role="tabpanel"] p[id]')].map((body) => body.textContent ?? ""),
      latestHead: reviewHead(container, 2),
      olderHead: reviewHead(container, 1),
      metas: [...container.querySelectorAll('[data-slot="review-meta"]')].map((node) => node.textContent ?? ""),
    }));
    expect(read.selected).toEqual([false, true, false]);
    expect(read.rows).toHaveLength(3);
    expect(read.rows.every((row) => row.lines === 2)).toBe(true);
    expect(read.rows.every((row) => row.timeBlock)).toBe(true);
    expect(read.rounds).toEqual([
      t("en", "pullRequests.reviewRound", { round: 2 }),
      t("en", "pullRequests.reviewRound", { round: 1 }),
    ]);
    expect(read.rows.map((row) => row.counts)).toEqual([
      `ship it ${t("en", "pullRequests.severityMustFix")} 2 ${t("en", "pullRequests.severityNit")} 1`,
      `ship it ${t("en", "pullRequests.severityNit")} 1`,
      "ship it",
    ]);
    expect(read.rows.map((row) => row.time)).toEqual([
      formatRelativeTime("2026-11-01 09:00:00", "en"),
      formatRelativeTime("2026-10-30 09:00:00", "en"),
      formatRelativeTime("2026-10-29 09:00:00", "en"),
    ]);
    expect(read.rows.every((row) => !row.timeInHead)).toBe(true);
    expect(read.rows.map((row) => row.sha)).toEqual([
      {
        href: "https://github.com/acme/web/commit/aaa111b",
        label: t("en", "pullRequests.openCommitOnGithub", { sha: "aaa111b" }),
        text: "aaa111b",
      },
      {
        href: "https://github.com/acme/web/commit/bbb222c",
        label: t("en", "pullRequests.openCommitOnGithub", { sha: "bbb222c" }),
        text: "bbb222c",
      },
      {
        href: "https://github.com/acme/web/commit/ccc333d",
        label: t("en", "pullRequests.openCommitOnGithub", { sha: "ccc333d" }),
        text: "ccc333d",
      },
    ]);
    const durationText = (locale: Locale) =>
      `${t(locale, "pullRequests.reviewDurationLabel")} ${t(locale, "pullRequests.reviewDurationMinutes", {
        minutes: 1,
        seconds: 5,
      })}`;
    expect(read.durations).toEqual([{ text: durationText("en"), title: null, labels: 1 }]);
    expect(
      await withMarkup(zhMarkup, (container) => {
        const label = t("zh_CN", "pullRequests.reviewDurationLabel");
        return [...container.querySelectorAll('[data-slot="review-duration"]')].map((span) => {
          const text = span.textContent ?? "";
          return { text, title: span.getAttribute("title"), labels: text.split(label).length - 1 };
        });
      }),
    ).toEqual([{ text: durationText("zh_CN"), title: null, labels: 1 }]);
    expect(read.foldControls).toBe(0);
    expect(read.bodies).toEqual([]);
    expect(read.latestHead).toContain(t("en", "pullRequests.reviewRound", { round: 2 }));
    expect(read.metas[0]).toContain(
      t("en", "pullRequests.reviewMeta", { model: "kimi-for-coding", provider: "openrouter" }),
    );
    expect(read.metas[1]).toContain("kimi-for-coding");
    expect((read.metas[1] ?? "").split("kimi-for-coding").length - 1).toBe(1);
    expect(markup).not.toContain("Everything the last round asked for is in.");
    expect(markup).not.toContain(t("en", "pullRequests.noReviews"));
  });

  test("a legacy-era tally rolls its non-vocabulary keys into one Other count", async () => {
    const reviews = page<PullRequestReview>([
      {
        verdict: "comment",
        model: "claude",
        provider: "",
        reviewed_at: "2026-11-01 09:00:00",
        head_sha: "legacy1a",
        round: 3,
        duration_ms: null,
        severity_counts: { critical: 2, info: 1 },
      },
      {
        verdict: "ship it",
        model: "kimi-for-coding",
        provider: "",
        reviewed_at: "2026-10-30 09:00:00",
        head_sha: "mixed01a",
        round: 2,
        duration_ms: null,
        severity_counts: { "must-fix": 1, critical: 2 },
      },
      {
        verdict: "ship it",
        model: "kimi-for-coding",
        provider: "",
        reviewed_at: "2026-10-29 09:00:00",
        head_sha: "known001",
        round: 1,
        duration_ms: null,
        severity_counts: { nit: 1, "should-fix": 3, "must-fix": 2 },
      },
    ]);
    const read = await withMarkup(
      face({ findings: page([]), failures: page([]), reviews }),
      (container) =>
        [...container.querySelectorAll('[data-slot="review-counts"]')].map((line) => ({
          text: line.textContent ?? "",
          severities: [...line.querySelectorAll('[data-slot="review-class-count"]')].map(
            (slot) => slot.getAttribute("data-severity"),
          ),
        })),
    );
    const otherLabel = t("en", "pullRequests.severityOther");
    expect(read).toEqual([
      { text: `comment ${otherLabel} 3`, severities: [CATCH_ALL_SEVERITY] },
      {
        text: `ship it ${t("en", "pullRequests.severityMustFix")} 1 ${otherLabel} 2`,
        severities: ["must-fix", CATCH_ALL_SEVERITY],
      },
      {
        text: `ship it ${t("en", "pullRequests.severityMustFix")} 2 ${t("en", "pullRequests.severityShouldFix")} 3 ${t("en", "pullRequests.severityNit")} 1`,
        severities: ["must-fix", "should-fix", "nit"],
      },
    ]);
  });

  test("a finding row names the round that first reported it, from the card's bottom row", async () => {
    const rounds = await withMarkup(face(), (container) =>
      [...container.querySelectorAll('[data-slot="finding"]')].map((row) => {
        const chip = row.querySelector('[data-slot="finding-round"]');
        if (chip === null) return null;
        const actions = chip.closest('[data-slot="finding-actions"]');
        return {
          text: chip.textContent ?? "",
          inBottomRow: actions !== null,
          withFoldButton:
            actions?.querySelector('button[aria-expanded][aria-controls]') !== null &&
            actions?.querySelector('[data-slot="finding-round"]') === chip,
        };
      }),
    );
    expect(rounds).toEqual([
      { text: t("en", "pullRequests.reviewRound", { round: 1 }), inBottomRow: true, withFoldButton: true },
      { text: t("en", "pullRequests.reviewRound", { round: 2 }), inBottomRow: true, withFoldButton: true },
      null,
    ]);
  });

  test("an empty head sha renders neither chip nor aside row", async () => {
    const emptySha = face(
      { reviews: page([]) },
      { head_sha: "" },
      null,
    );
    expect(
      await withMarkup(emptySha, (container) =>
        [...container.querySelectorAll<HTMLElement>('[data-slot="head-sha"]')].map((chip) => chip.textContent ?? ""),
      ),
    ).toEqual([]);
    expect(emptySha).not.toContain(t("en", "pullRequests.headSha"));
    expect(emptySha).not.toContain(t("en", "pullRequests.factHead"));
    expect(emptySha).toContain(t("en", "pullRequests.noVerdict"));
  });

  test("review history renders inside the Reviews tab and never in an aside timeline", async () => {
    const reviews = page(
      Array.from({ length: 6 }, (_, index) => ({
        verdict: "ship it",
        model: `model-${index}`,
        provider: "",
        reviewed_at: `2026-10-31 ${String(12 - index).padStart(2, "0")}:00:00`,
        head_sha: `sha${index}`,
        round: 6 - index,
        duration_ms: null,
        severity_counts: {},
      })),
    );
    const markup = face({ reviews, failures: page([]) }, {}, DETAIL.latest_review);
    expect(markup).not.toContain('data-slot="activity-entry"');
    expect(markup).not.toContain('data-slot="timeline-truncated"');
    expect(markup).not.toContain("<aside");
  });

  test("a failure's first line renders as escaped text and the remaining output stays in details", async () => {
    const markup = failing();
    expect((await withMarkup(markup, familyTabs)).map((tab) => tab.selected)).toEqual([
      false,
      false,
      true,
    ]);
    expect(markup).toContain("sandbox");
    expect(markup).toContain("exit 1: &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(markup).not.toContain("<script>");
    expect(
      await withMarkup(markup, (container) => {
        const block = container.querySelector('[role="tabpanel"] li[data-tone="danger"]');
        return block === null ? null : (block.textContent ?? "");
      }),
    ).toContain("sandbox");
    const failureText = (error: string) =>
      face({
        findings: page([]),
        reviews: page([]),
        failures: page([{ stage: "sandbox", error, message: null, error_code: null, track_id: null, created_at: "2026-10-31 23:00:00", token_total: null, cost_usd: null, rp: null }]),
      });
    const multiline = failureText("a\nb");
    expect(multiline).toContain(t("en", "pullRequests.failureRemainingOutput"));
    const folded = await withMarkup(multiline, (container) => ({
      diagnosis: container.querySelector('[role="tabpanel"] li[data-tone="danger"] p')?.textContent ?? "",
      evidence: container.querySelector('[role="tabpanel"] pre')?.textContent ?? "",
    }));
    expect(folded.diagnosis).toBe("a");
    expect(folded.evidence).toBe("b");
    expect(folded.evidence.startsWith(folded.diagnosis)).toBe(false);
    expect(
      await withMarkup(markup, (container) => container.querySelector('[role="tabpanel"] details') !== null),
    ).toBe(false);
    const trailing = await withMarkup(failureText("boom\n"), (container) => ({
      details: container.querySelector('[role="tabpanel"] details') !== null,
      text: container.querySelector('[role="tabpanel"] li[data-tone="danger"]')?.textContent ?? "",
    }));
    expect(trailing.details).toBe(false);
    expect(trailing.text).toContain("boom");
  });

  test("a failure with no recorded stage renders neither stage chip nor dangling separator", async () => {
    const read = await withMarkup(
      face({
        findings: page([]),
        reviews: page([]),
        failures: page([{ stage: "", error: "boom", message: null, error_code: null, track_id: null, created_at: "2026-10-31 23:00:00", token_total: null, cost_usd: null, rp: null }]),
      }),
      (container) => {
        const row = container.querySelector<HTMLElement>('[role="tabpanel"] li[data-tone="danger"]');
        return {
          rowText: row?.textContent ?? "",
          stageChip: container.querySelector('[role="tabpanel"] [data-slot="failure-stage"]') !== null,
        };
      },
    );
    expect(read.stageChip).toBe(false);
    expect(read.rowText).toContain("boom");
    expect(read.rowText).not.toMatch(/^\s*·|·\s*$/);
  });

  test("the failures list renders inside a card container without left accent bars", async () => {
    const read = await withMarkup(
      face({
        findings: page([]),
        reviews: page([]),
        failures: page([
          { stage: "runner", error: "first boom", message: null, error_code: null, track_id: null, created_at: "2026-10-31 23:00:00", token_total: null, cost_usd: null, rp: null },
          { stage: "runner", error: "second boom", message: null, error_code: null, track_id: null, created_at: "2026-10-31 23:10:00", token_total: null, cost_usd: null, rp: null },
        ]),
      }),
      (container) => {
        const card = container.querySelector<HTMLElement>('[data-slot="failures-list-container"]');
        const rows = [...container.querySelectorAll<HTMLElement>('[role="tabpanel"] li[data-tone="danger"]')];
        return {
          cardClass: card?.className ?? "",
          cardBg: card?.className ?? "",
          cardBorder: card?.className ?? "",
          rows: rows.map((row) => row.className),
        };
      },
    );
    expect(read.cardClass).toContain("rounded-(--radius-control)");
    expect(read.cardBg).toContain("bg-(--surface-card)");
    expect(read.cardBorder).toContain("border border-(--border-subtle)");
    expect(read.rows).toHaveLength(2);
    for (const rowClass of read.rows) {
      expect(rowClass).not.toContain("border-l-2");
      expect(rowClass).toContain("border-b border-(--border-subtle)");
      expect(rowClass).toContain("last:border-b-0");
    }
  });

  test("a classified failure's first line carries its summary, code and shortened track id", async () => {
    const classified = {
      stage: "runner" as const,
      error: `budget-exhausted: {"budgetWindow":"runner"} — mechanism text`,
      message: FAILURE_SUMMARIES["review.budget.runner_spent"],
      error_code: "review.budget.runner_spent",
      track_id: "9f2c1d4e-aaaa-bbbb-cccc-000000000001",
      created_at: "2026-11-02 00:00:00",
      token_total: null,
      cost_usd: null,
      rp: null,
    };
    const read = await withMarkup(
      face({ findings: page([]), reviews: page([]), failures: page([classified]) }),
      (container) => {
        const block = container.querySelector('[role="tabpanel"] li[data-tone="danger"]');
        return {
          firstLine: block?.querySelector("p")?.textContent ?? "",
          detail: container.querySelector('[role="tabpanel"] pre')?.textContent ?? "",
          text: block?.textContent ?? "",
        };
      },
    );
    expect(read.firstLine).toBe(
      `${FAILURE_SUMMARIES["review.budget.runner_spent"]} · review.budget.runner_spent · track 9f2c1d4e`,
    );
    // The mechanism text never reaches the first line; it stays in the disclosure.
    expect(read.firstLine).not.toContain("mechanism text");
    expect(read.detail).toContain("mechanism text");
    expect(read.text).not.toContain("9f2c1d4e-aaaa-bbbb-cccc-000000000001");
  });

  test("a row carrying a code this build no longer knows still renders its own message and error", async () => {
    // `review.github.unavailable` left the closed set; a stale row must still
    // render its stored sentence and its mechanism detail, never blank the tab
    // or fall back to a code lookup that yields nothing.
    const stale = {
      stage: "pipeline" as const,
      error: "gh: unavailable — the App token could not be minted",
      message: "The review environment could not be started. Nothing was charged; it will be retried.",
      error_code: "review.github.unavailable",
      track_id: null,
      created_at: "2026-11-05 00:00:00",
      token_total: null,
      cost_usd: null,
      rp: null,
    };
    const read = await withMarkup(
      face({ findings: page([]), reviews: page([]), failures: page([stale]) }),
      (container) => ({
        rows: container.querySelectorAll('[role="tabpanel"] li[data-tone="danger"]').length,
        firstLine: container.querySelector('[role="tabpanel"] li[data-tone="danger"] p')?.textContent ?? "",
        detail: container.querySelector('[role="tabpanel"] pre')?.textContent ?? "",
      }),
    );
    expect(read.rows).toBe(1);
    expect(read.firstLine).toBe(
      "The review environment could not be started. Nothing was charged; it will be retried.",
    );
    expect(read.detail).toBe("gh: unavailable — the App token could not be minted");
  });

  test("a historical failure (no code) renders its first line exactly as before", async () => {
    const historical = {
      stage: "sandbox" as const,
      error: "the attempt container could not be proven\nsecond line",
      message: null,
      error_code: null,
      track_id: null,
      created_at: "2026-10-31 23:00:00",
      token_total: null,
      cost_usd: null,
      rp: null,
    };
    const read = await withMarkup(
      face({ findings: page([]), reviews: page([]), failures: page([historical]) }),
      (container) => ({
        firstLine: container.querySelector('[role="tabpanel"] li[data-tone="danger"] p')?.textContent ?? "",
        detail: container.querySelector('[role="tabpanel"] pre')?.textContent ?? "",
      }),
    );
    expect(read.firstLine).toBe("the attempt container could not be proven");
    expect(read.detail).toBe("second line");
  });

  test("a finding body id encodes punctuation, so distinct ids never collide", async () => {
    const finding = (finding_id: string, body: string) => ({
      finding_id,
      severity: "nit",
      title: "",
      file_path: "",
      line: null,
      body,
      review_round: null,
    });
    const markup = face({
      findings: page([finding("f 1", "First record."), finding("f-1", "Second record.")]),
    });
    expect(recordId("base", "f 1")).not.toBe(recordId("base", "f-1"));
    const read = await withMarkup(markup, (container) => {
      const bodies = [...container.querySelectorAll<HTMLElement>('[data-slot="finding-detail"]')];
      const bodyOf = (id: string) => bodies.find((body) => body.id === id) ?? null;
      return [...container.querySelectorAll<HTMLElement>('[data-slot="finding"] button[aria-controls]')].map((control) => {
        const id = control.getAttribute("aria-controls") ?? "";
        return { id, text: bodyOf(id)?.textContent ?? "" };
      });
    });
    expect(read).toHaveLength(2);
    expect(new Set(read.map(({ id }) => id)).size).toBe(2);
    expect(read[0]?.text).toContain("First record.");
    expect(read[1]?.text).toContain("Second record.");
  });

  test("the pager reports the loaded range over the section total and respects the bounds", async () => {
    const pages = {
      ...RECORDS,
      findings: page(FINDINGS, 25),
    };
    const range = (container: HTMLElement) =>
      container.querySelector('[data-slot="long-list-status"]')?.textContent ?? "";
    const controls = (container: HTMLElement) =>
      [
        ...container.querySelectorAll<HTMLButtonElement>('[data-slot="long-list-nav"] button'),
      ].map((button) => ({
        label: button.textContent ?? "",
        disabled: button.disabled,
      }));
    const built = scene(pages, {}, DETAIL.latest_review, MUST_FIX);
    const read = (container: HTMLElement) => ({
      range: range(container),
      controls: controls(container),
      rows: container.querySelectorAll('[data-slot="finding"]').length,
    });
    const first = await withMarkup(render(built.detail, recordsOf(built.pages)), read);
    expect(first.range).toBe(t("en", "common.longList.range", { from: 1, to: 3, total: 25 }));
    expect(first.rows).toBe(3);
    expect(first.controls).toEqual([
      { label: t("en", "common.longList.previous"), disabled: true },
      { label: t("en", "common.longList.next"), disabled: false },
    ]);

    const last = await withMarkup(render(built.detail, recordsOf(built.pages, 20)), read);
    expect(last.range).toBe(t("en", "common.longList.range", { from: 21, to: 23, total: 25 }));
    expect(last.rows).toBe(3);
    expect(last.controls).toEqual([
      { label: t("en", "common.longList.previous"), disabled: false },
      { label: t("en", "common.longList.next"), disabled: true },
    ]);
  });

  test("a page that dropped rows says so beside the range; a clean page says nothing", async () => {
    const built = scene({ ...RECORDS, findings: page(FINDINGS.slice(0, 2), 3) }, {}, DETAIL.latest_review, MUST_FIX);
    const note = (pages: RecordPages) =>
      withMarkup(render(built.detail, recordsOf(pages)), (container) => ({
        note: container.querySelector('[data-slot="pager-dropped"]')?.textContent ?? null,
      }));
    expect(
      await note({ ...built.pages, findings: { ...built.pages.findings, dropped: 1 } }),
    ).toEqual({ note: t("en", "pullRequests.pageDropped", { count: 1 }) });
    expect(await note(built.pages)).toEqual({ note: null });

    const droppedAll = await withMarkup(
      render(built.detail, recordsOf({ ...built.pages, findings: { items: [], total: 3, dropped: 2 } })),
      (container) => ({
        note: container.querySelector('[data-slot="pager-dropped"]')?.textContent ?? null,
        state: container.querySelector('[data-slot="long-list-pagination"]')?.getAttribute("data-state"),
        status: container.querySelector('[data-slot="long-list-status"]')?.textContent ?? "",
      }),
    );
    expect(droppedAll).toEqual({
      note: t("en", "pullRequests.pageDropped", { count: 2 }),
      state: "ready",
      status: t("en", "common.longList.range", { from: 0, to: 0, total: 3 }),
    });
  });

  test("a page that shrank under a stale offset is not announced as loaded rows and keeps a polite live status", async () => {
    const built = scene({ ...RECORDS, findings: page([], 20) }, {}, DETAIL.latest_review, MUST_FIX);
    const read = (offset: number) =>
      withMarkup(render(built.detail, recordsOf(built.pages, offset)), (container) => {
        const label = container.querySelector('[data-slot="long-list-status"]');
        return {
          status: label?.textContent ?? "",
          live: label?.getAttribute("aria-live") ?? null,
          rows: container.querySelectorAll('[data-slot="finding"]').length,
        };
      });
    for (const offset of [20, 30]) {
      const view = await read(offset);
      expect(view.status).toBe(t("en", "common.loading"));
      expect(view.live).toBe("polite");
      expect(view.rows).toBe(0);
      expect(view.status).not.toContain("11–20");
    }
  });

  test("the findings filter lives in the toolbar row, only while the PR has findings", async () => {
    const filter = async (markup: string) =>
      withMarkup(markup, (container) => {
        const trigger = container.querySelector(`[role="combobox"][aria-label="${t("en", "pullRequests.filterSeverity")}"]`);
        const toolbar = container.querySelector('[data-slot="record-toolbar"]');
        const findingsPanel = container.querySelector('[role="tabpanel"][data-state="active"]');
        return {
          present: trigger !== null,
          name: trigger?.getAttribute("aria-label") ?? "",
          inToolbar: toolbar !== null && toolbar.querySelector('[role="combobox"]') !== null,
          inFindingsBody: findingsPanel?.querySelector('[role="combobox"]') !== null,
        };
      });
    expect(await filter(face())).toEqual({
      present: true,
      name: t("en", "pullRequests.filterSeverity"),
      inToolbar: true,
      inFindingsBody: false,
    });
    expect((await filter(face({ findings: page([]) }))).present).toBe(false);
  });

  test("a failed section read renders its retry and claims nothing about an empty list", async () => {
    const cases: Array<{
      section: "findings" | "reviews" | "failures";
      pages: Partial<RecordPages>;
      emptyCopy: DictionaryKey;
      rows: string;
    }> = [
      {
        section: "findings",
        pages: {},
        emptyCopy: "pullRequests.noFindings",
        rows: "Use a parameterized query",
      },
      {
        section: "reviews",
        pages: { findings: page([]), reviews: page(REVIEWS), failures: page([]) },
        emptyCopy: "pullRequests.noReviews",
        rows: "The refresh race is still reachable.",
      },
      {
        section: "failures",
        pages: { findings: page([]), reviews: page([]), failures: page(FAILURES) },
        emptyCopy: "pullRequests.noFailures",
        rows: "<script>alert(1)</script>",
      },
    ];

    for (const { section, pages, emptyCopy, rows } of cases) {
      const built = scene(pages);
      const markup = render(built.detail, {
        ...recordsOf(built.pages),
        [section]: { offset: 0, severity: "", status: "error" as const, page: null, newest: null },
      });
      const read = await withMarkup(markup, (container) => {
        const alert = container.querySelector('[data-slot="long-list-error"]');
        return {
          retry: [...(alert?.querySelectorAll("button") ?? [])].map((button) => button.textContent),
          text: container.textContent ?? "",
        };
      });
      expect(read.retry).toEqual([t("en", "common.retry")]);
      expect(read.text).not.toContain(t("en", emptyCopy));
      expect(read.text).not.toContain(rows);
    }
  });

  test("a filtered findings window with no match names the filter, not the PR", async () => {
    const built = scene({ findings: page([], 3) }, {}, DETAIL.latest_review, MUST_FIX);
    const copy = (severity: string) =>
      withMarkup(render(built.detail, recordsOf({ ...built.pages, findings: page([]) }, 0, severity)), (container) =>
        container.querySelector('[role="tabpanel"] p')?.textContent ?? "",
      );
    expect(await copy("nit")).toBe(
      t("en", "pullRequests.noFindingsForSeverity", { severity: t("en", "pullRequests.severityNit") }),
    );
    expect(await copy("must-fix")).toBe(
      t("en", "pullRequests.noFindingsForSeverity", { severity: t("en", "pullRequests.severityMustFix") }),
    );
    expect(await copy("blocker")).toBe(
      t("en", "pullRequests.noFindingsForSeverity", { severity: "blocker" }),
    );
    expect(await copy("")).toBe(t("en", "pullRequests.noFindings"));
  });

  test("the loading face keeps the back control outside the busy region", async () => {
    const read = await withMarkup(
      renderToStaticMarkup(
        createElement(PullRequestDetailFace, {
          locale: "en",
          scope: { kind: "target", targetId: "1" },
          prKey: "acme/web/133",
          prRef: { owner: "acme", repo: "web", number: 133 },
          onBack: () => {},
        }),
      ),
      (container) => {
        const back = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
          (button) => button.textContent === t("en", "pullRequests.backToList"),
        );
        const busy = container.querySelector('[aria-busy="true"]');
        return {
          backRendered: back !== undefined,
          backDisabled: back?.disabled ?? true,
          backBusy: back !== undefined && back.closest('[aria-busy="true"]') !== null,
          backHidden: back !== undefined && back.closest('[aria-hidden="true"]') !== null,
          contentBusy: busy !== null,
          status: busy?.querySelector('[role="status"]')?.textContent ?? null,
        };
      },
    );
    expect(read).toEqual({
      backRendered: true,
      backDisabled: false,
      backBusy: false,
      backHidden: false,
      contentBusy: true,
      status: t("en", "common.loading"),
    });
  });

  test("renders standalone .fc cards with severity .bg pills, rich code blocks and no nested details or backtick leaks", async () => {
    const items = [
      {
        ...FINDINGS[0]!,
        severity: "may-fix",
        body: "Wrap `claimAtomic()` in a transaction.\n```ts\nconst ok = await claimAtomic(id);\n```",
        fix: "Use `ON CONFLICT DO NOTHING` before insert.",
      },
      { ...FINDINGS[2]!, severity: "nit", title: "Nit term check" },
    ];
    const markup = face({ findings: page(items) });
    await withMarkup(markup, (container) => {
      const cards = [...container.querySelectorAll<HTMLElement>('[data-slot="finding"]')];
      expect(cards).toHaveLength(2);
      for (const card of cards) {
        expect(card.className).toContain("rounded-(--radius-control)");
        expect(card.className).toContain("bg-(--surface-card)");
        expect(card.className).not.toContain("border-l-2");
        expect(card.querySelectorAll("details")).toHaveLength(0);
      }
      const mayPill = cards[0]!.querySelector('[data-slot="finding-severity"]')!;
      expect(mayPill.className).toContain("bg-(--tone-accent-bg)");
      expect(mayPill.className).toContain("border-(--tone-accent-border)");
      const nitPill = cards[1]!.querySelector('[data-slot="finding-severity"]')!;
      expect(nitPill.textContent).toBe(t("en", "pullRequests.severityNit"));

      const detail = cards[0]!.querySelector('[data-slot="finding-detail"]')!;
      expect(detail.querySelector('[data-slot="finding-code"]')?.textContent).toBe(
        "const ok = await claimAtomic(id);",
      );
      const inlineCodes = [...detail.querySelectorAll("code")].map((node) => node.textContent);
      expect(inlineCodes).toContain("claimAtomic()");
      expect(inlineCodes).toContain("ON CONFLICT DO NOTHING");
      expect(detail.textContent).not.toContain("```");
      expect(cards[0]!.querySelector('[data-slot="finding-detail"] details')).toBeNull();

      // Expand link text and ZH unified severity terms.
      expect(cards[1]!.querySelector('button[aria-expanded]')?.textContent).toBe(
        t("en", "pullRequests.showWhyFix"),
      );
    });
    const zh = renderToStaticMarkup(
      createElement(PullRequestDetailView, {
        locale: "zh_CN",
        detail: scene({ findings: page(items) }).detail,
        records: recordsOf(scene({ findings: page(items) }).pages),
        onEnsureSection: () => {},
        onLoadPage: () => {},
      }),
    );
    expect(zh).toContain("可选改进");
    expect(zh).toContain("细微提示");
  });

  test("renders resolved findings defensively with Resolved in R{round} pill and disabled unchecked checkbox", async () => {
    const items = [
      {
        ...FINDINGS[0]!,
        state: "addressed" as const,
        last_seen_round: 2,
        resolution_summary: "Verified atomic claim in R2.",
      },
      { ...FINDINGS[1]!, state: "dismissed" as const, last_seen_round: 2 },
      FINDINGS[2]!,
    ];
    const markup = face({ findings: page(items) });
    await withMarkup(markup, (container) => {
      const resolvedCards = [...container.querySelectorAll<HTMLElement>('[data-resolved="true"]')];
      expect(resolvedCards).toHaveLength(2);
      expect(resolvedCards[0]!.querySelector('[data-slot="finding-severity"]')?.textContent).toBe(
        "Resolved in R2",
      );
      const boxes = resolvedCards.map(
        (card) => card.querySelector<HTMLInputElement>('[data-slot="finding-select"]')!,
      );
      expect(boxes.map((box) => [box.checked, box.disabled])).toEqual([
        [false, true],
        [false, true],
      ]);
      expect(resolvedCards[0]!.textContent).toContain("Verified atomic claim in R2.");
      // Toolbar M / K counts only selectable open findings (K = 1 open nit).
      expect(container.querySelector('[data-slot="findings-selection-bar"]')?.textContent).toContain(
        t("en", "pullRequests.selectedRatio", { selected: 1, total: 1 }),
      );
    });
  });

  test("the reading order runs header, score gate, toolbar, then record list without an aside", async () => {
    const layout = await withMarkup(face(), (container) => {
      const header = container.querySelector("header");
      const scoreRegion = container.querySelector('[data-slot="score-gate-region"]');
      const toolbar = container.querySelector('[data-slot="record-toolbar"]');
      const tabsList = container.querySelector(`[aria-label="${t("en", "pullRequests.recordsLabel")}"]`);
      const recordMain = container.querySelector('[data-slot="record-main"]');
      const recordList = container.querySelector('[data-slot="record-list"]');
      const follows = (a: Element | null, b: Element | null) =>
        a !== null && b !== null && (a.compareDocumentPosition(b) & 4) !== 0;
      return {
        toolbarLabelled: tabsList !== null,
        recordMainExists: recordMain !== null,
        recordListExists: recordList !== null,
        inDocumentOrder:
          follows(header, scoreRegion) &&
          follows(scoreRegion, toolbar) &&
          follows(toolbar, recordList) &&
          follows(tabsList, recordList),
        noAside: container.querySelector("aside") === null,
        toolbarInMain: recordMain !== null && toolbar !== null && recordMain.contains(toolbar),
        listInMain: recordMain !== null && recordList !== null && recordMain.contains(recordList),
      };
    });
    expect(layout).toEqual({
      toolbarLabelled: true,
      recordMainExists: true,
      recordListExists: true,
      inDocumentOrder: true,
      noAside: true,
      toolbarInMain: true,
      listInMain: true,
    });
  });
});

describe("reviewing-now badge on the detail header (D11)", () => {
  const IDLE_HEAD = ROW_HEAD.head_sha.slice(0, 7);

  test("a live lock carries the holding attempt's head sha", () => {
    const markup = face(
      {},
      { reviewing: { state: "live", head_sha: "abc1234def567", acquired_at: "2026-11-01T10:00:00.000Z" } },
    );
    expect(markup).toContain(t("en", "pullRequests.reviewingHead", { head: "abc1234" }));
  });

  test("a live lock with no head sha carries its acquisition time instead", () => {
    const acquiredAt = new Date(Date.now() - 5 * 60_000).toISOString();
    const markup = face({}, { reviewing: { state: "live", head_sha: "", acquired_at: acquiredAt } });
    expect(markup).toContain(
      t("en", "pullRequests.reviewingSince", { time: formatRelativeTime(acquiredAt, "en") }),
    );
  });

  test("no live lock paints no badge — and no unknown note either", () => {
    const markup = face({}, { reviewing: { state: "none" } });
    expect(markup).toContain(t("en", "pullRequests.state.merged"));
    expect(markup).not.toContain(t("en", "pullRequests.reviewingUnknown"));
    expect(markup).not.toContain(t("en", "pullRequests.reviewingHead", { head: IDLE_HEAD }));
  });

  test("an unreadable inflight read paints unknown, never the reviewing badge", () => {
    const markup = face({}, { reviewing: { state: "unknown" } });
    expect(markup).toContain(t("en", "pullRequests.reviewingUnknown"));
    expect(markup).not.toContain(t("en", "pullRequests.reviewingHead", { head: IDLE_HEAD }));
  });
});
