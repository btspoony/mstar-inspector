import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { matchRoute } from "../../src/spa/router";
import { DashboardPage } from "../../src/spa/pages";
import { PrQueuePage } from "../../src/spa/pages/PrQueuePage";
import { InsightsPage } from "../../src/spa/pages/InsightsPage";
import { clearQueryCache } from "../../src/spa/query-cache";
import { LOCATION_UPDATED_EVENT } from "../../src/spa/shell";
import { jsonResponse, mountView, press, scene } from "./pull-request-fixtures";
import type { PullRequestRow } from "../../src/spa/pages/data";

const BOOT: SpaBoot = { locale: "en", login: null, name: null, workspaceRef: "acme" };

const LIST_ROW: PullRequestRow = {
  number: 418,
  owner: "acme",
  repo: "api",
  title: "Deep linked PR",
  state: "open",
  head_sha: "abc1234",
  first_seen_at: "2026-12-28 08:00:00",
  last_seen_at: "2026-12-28 09:00:00",
  reviewing: { state: "none" },
  latest_review: { verdict: "ship it", reviewed_at: "2026-12-28 09:00:00" },
  failure_count: 0,
};

const DETAIL_SCENE = scene({}, { owner: "acme", repo: "api", number: 418, title: "Deep linked PR" }, null);

function workspaceFetch(calls: string[]): typeof fetch {
  return (async (input: unknown) => {
    const url = new URL(String(input), "http://localhost");
    calls.push(`${url.pathname}${url.search}`);
    if (url.pathname.endsWith("/pull-requests/acme/api/418")) return jsonResponse(DETAIL_SCENE.detail);
    for (const section of ["findings", "reviews", "failures"] as const) {
      if (url.pathname.endsWith(`/pull-requests/acme/api/418/${section}`)) {
        const page = DETAIL_SCENE.pages[section];
        return jsonResponse({ items: page.items, total: page.total, limit: page.limit ?? 10 });
      }
    }
    if (url.pathname.endsWith("/feedback")) return jsonResponse({ items: [] });
    if (url.pathname.endsWith("/pull-requests")) {
      return jsonResponse({ pull_requests: [LIST_ROW], repos: ["acme/api"] });
    }
    if (url.pathname.includes("/api/insights/summary")) {
      return jsonResponse({}, 200);
    }
    if (url.pathname.includes("/api/insights/token-usage")) {
      return jsonResponse({}, 200);
    }
    return jsonResponse({}, 200);
  }) as unknown as typeof fetch;
}

describe("PrQueuePage", () => {
  test("renders the localized queue title and writes row opens through replaceState", async () => {
    const calls: string[] = [];
    const { container, win, unmount } = await mountView(
      createElement(PrQueuePage, { boot: BOOT }),
      { fetch: workspaceFetch(calls), url: "http://localhost/dashboard/acme/prs" },
    );
    try {
      expect(container.querySelector("h1")?.textContent).toBe(t("en", "pullRequests.queueTitle"));
      expect(calls.some((url) => url.startsWith("/dashboard/acme/api/pull-requests"))).toBe(true);
      expect(container.querySelector('[data-slot="pr-queue-stream"]')).not.toBeNull();
      for (let tick = 0; tick < 8; tick += 1) {
        await act(async () => {});
      }
      const subtitle = container.querySelector('[data-slot="page-header-subtitle"]')?.textContent ?? "";
      expect(subtitle).toContain("acme");
      expect(subtitle).toBe(t("en", "pullRequests.queueSubtitle", { workspace: "acme", count: 1, live: 0 }));

      const titleButton = [...container.querySelectorAll("button")].find(
        (b) => b.textContent === LIST_ROW.title,
      );
      await press(win, titleButton);
      expect(new URLSearchParams(win.location.search).get("pr")).toBe("acme/api/418");
      expect(container.textContent ?? "").toContain("Deep linked PR");
    } finally {
      await unmount();
    }
  });

  test("deep link ?pr=acme/api/418 opens detail, back writes URL via replaceState, popstate restores", async () => {
    const calls: string[] = [];
    const { container, win, unmount } = await mountView(
      createElement(PrQueuePage, { boot: BOOT }),
      {
        fetch: workspaceFetch(calls),
        url: "http://localhost/dashboard/acme/prs?pr=acme%2Fapi%2F418",
      },
    );
    try {
      expect(container.textContent ?? "").toContain("Deep linked PR");
      expect(container.querySelector('[data-slot="page-header"]')).toBeNull();
      let replaceCalls = 0;
      const originalReplace = win.history.replaceState.bind(win.history);
      win.history.replaceState = ((...args: Parameters<typeof win.history.replaceState>) => {
        replaceCalls += 1;
        originalReplace(...args);
      }) as typeof win.history.replaceState;

      const back = [...container.querySelectorAll("button")].find(
        (b) => b.textContent === t("en", "pullRequests.backToList"),
      );
      await press(win, back);
      expect(replaceCalls).toBeGreaterThan(0);
      expect(new URLSearchParams(win.location.search).get("pr")).toBeNull();
      expect(container.querySelector('[data-slot="pr-queue-stream"]')).not.toBeNull();

      await act(async () => {
        win.history.replaceState(null, "", "/dashboard/acme/prs?pr=acme%2Fapi%2F418");
        win.dispatchEvent(new win.Event("popstate"));
      });
      await act(async () => {});
      expect(container.textContent ?? "").toContain("Deep linked PR");
    } finally {
      await unmount();
    }
  });

  test("passes addressed workspace membership canManage/planId to detail (member rerun refusal vs owner)", async () => {
    for (const role of ["member", "owner"] as const) {
      clearQueryCache();
      const calls: string[] = [];
      const boot: SpaBoot = {
        locale: "en",
        login: "dana",
        name: "Dana",
        workspaceRef: "acme",
        deploymentMode: "self-hosted",
        memberships: [{ id: "acme", slug: "acme", name: "Acme", role, plan: "Free", planId: "free" }],
      };
      const { container, unmount } = await mountView(
        createElement(PrQueuePage, { boot }),
        {
          fetch: workspaceFetch(calls),
          url: "http://localhost/dashboard/acme/prs?pr=acme%2Fapi%2F418&rerun=1",
        },
      );
      try {
        for (let i = 0; i < 20 && container.querySelector('[data-slot="rerun-head-sha"]') === null; i += 1) {
          await act(async () => Bun.sleep(0));
        }
        expect(container.textContent ?? "").toContain("Deep linked PR");
        expect(container.querySelector('[data-slot="rerun-refusal-banner"]') !== null).toBe(
          role === "member",
        );
        expect(container.querySelector('[data-slot="rerun-confirmation-banner"]') !== null).toBe(
          role === "owner",
        );
      } finally {
        await unmount();
      }
    }
    clearQueryCache();
  });

  test("header summary never renders 0 counts while initial list load is pending or fails", async () => {
    clearQueryCache();
    const gate = Promise.withResolvers<Response>();
    const liveRow: PullRequestRow = {
      ...LIST_ROW,
      reviewing: { state: "live", head_sha: "abc1234", acquired_at: LIST_ROW.last_seen_at },
    };
    const pendingFetch = (async (input: unknown) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.endsWith("/pull-requests")) return gate.promise;
      return workspaceFetch([])(input as RequestInfo);
    }) as unknown as typeof fetch;
    const first = await mountView(createElement(PrQueuePage, { boot: BOOT }), {
      fetch: pendingFetch,
      url: "http://localhost/dashboard/acme/prs",
    });
    try {
      const subtitle = () =>
        first.container.querySelector('[data-slot="page-header-subtitle"]')?.textContent ?? "";
      expect(subtitle()).toBe("acme");
      expect(subtitle()).not.toContain("visible pull requests");

      await act(async () => {
        gate.resolve(jsonResponse({ pull_requests: [liveRow], repos: ["acme/api"] }));
      });
      for (let tick = 0; tick < 6; tick += 1) await act(async () => {});
      expect(subtitle()).toBe(
        t("en", "pullRequests.queueSubtitle", { workspace: "acme", count: 1, live: 1 }),
      );
    } finally {
      await first.unmount();
    }

    const failingFetch = (async (input: unknown) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.endsWith("/pull-requests")) return jsonResponse({ error: "boom" }, 500);
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const failed = await mountView(createElement(PrQueuePage, { boot: BOOT }), {
      fetch: failingFetch,
      url: "http://localhost/dashboard/acme/prs",
    });
    try {
      for (let tick = 0; tick < 8; tick += 1) await act(async () => {});
      const subtitle =
        failed.container.querySelector('[data-slot="page-header-subtitle"]')?.textContent ?? "";
      expect(subtitle).toBe("acme");
      expect(subtitle).not.toContain("0 visible");
    } finally {
      await failed.unmount();
    }
  });

  test("header summary and search track LOCATION_UPDATED_EVENT without popstate and workspace switch via popstate", async () => {
    clearQueryCache();
    const betaRow2: PullRequestRow = { ...LIST_ROW, number: 419, title: "Beta second PR" };
    const calls: string[] = [];
    const fetchByWorkspace = (async (input: unknown) => {
      const url = new URL(String(input), "http://localhost");
      calls.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/dashboard/beta/api/pull-requests") {
        return jsonResponse({
          pull_requests: [
            {
              ...LIST_ROW,
              reviewing: { state: "live", head_sha: "def5678", acquired_at: LIST_ROW.last_seen_at },
            },
            betaRow2,
          ],
          repos: ["acme/api"],
        });
      }
      return workspaceFetch([])(input as RequestInfo);
    }) as unknown as typeof fetch;
    const { container, win, unmount } = await mountView(
      createElement(PrQueuePage, { boot: BOOT }),
      { fetch: fetchByWorkspace, url: "http://localhost/dashboard/acme/prs" },
    );
    try {
      const subtitle = () =>
        container.querySelector('[data-slot="page-header-subtitle"]')?.textContent ?? "";
      for (let tick = 0; tick < 6; tick += 1) await act(async () => {});
      expect(subtitle()).toBe(
        t("en", "pullRequests.queueSubtitle", { workspace: "acme", count: 1, live: 0 }),
      );

      await act(async () => {
        win.history.replaceState(null, "", "/dashboard/acme/prs?pr=acme%2Fapi%2F418");
        win.dispatchEvent(new win.Event(LOCATION_UPDATED_EVENT));
      });
      for (let tick = 0; tick < 8; tick += 1) await act(async () => {});
      expect(container.querySelector('[data-slot="page-header"]')).toBeNull();
      expect(container.textContent ?? "").toContain("Deep linked PR");

      await act(async () => {
        win.history.replaceState(null, "", "/dashboard/acme/prs");
        win.dispatchEvent(new win.Event(LOCATION_UPDATED_EVENT));
      });
      for (let tick = 0; tick < 6; tick += 1) await act(async () => {});
      expect(subtitle()).toBe(
        t("en", "pullRequests.queueSubtitle", { workspace: "acme", count: 1, live: 0 }),
      );

      await act(async () => {
        win.history.pushState(null, "", "/dashboard/beta/prs");
        win.dispatchEvent(new win.Event("popstate"));
      });
      for (let tick = 0; tick < 8; tick += 1) await act(async () => {});
      expect(calls.some((url) => url.startsWith("/dashboard/beta/api/pull-requests"))).toBe(true);
      expect(subtitle()).toBe(
        t("en", "pullRequests.queueSubtitle", { workspace: "beta", count: 2, live: 1 }),
      );
    } finally {
      await unmount();
      clearQueryCache();
    }
  });

  test("DashboardPage dispatches prs and insights routes to the new pages", async () => {
    const calls: string[] = [];
    const { container, unmount } = await mountView(
      createElement(DashboardPage, {
        route: matchRoute("/dashboard/acme/prs"),
        boot: BOOT,
      }),
      { fetch: workspaceFetch(calls), url: "http://localhost/dashboard/acme/prs" },
    );
    try {
      for (let i = 0; i < 10 && !container.querySelector("h1"); i += 1) {
        await act(async () => {});
      }
      expect(container.querySelector("h1")?.textContent).toBe(t("en", "pullRequests.queueTitle"));
    } finally {
      await unmount();
    }

    const insightsMount = await mountView(
      createElement(DashboardPage, {
        route: matchRoute("/dashboard/acme/insights"),
        boot: BOOT,
      }),
      { fetch: workspaceFetch(calls), url: "http://localhost/dashboard/acme/insights" },
    );
    try {
      for (let i = 0; i < 10 && !insightsMount.container.querySelector("h1"); i += 1) {
        await act(async () => {});
      }
      expect(insightsMount.container.querySelector("h1")?.textContent).toBe(t("en", "nav.insights"));
    } finally {
      await insightsMount.unmount();
    }
  });
});

const TARGET_LIST_ROW = {
  target_id: "t-1",
  repo_id: 123,
  repo_owner: "acme",
  repo_name: "api",
  bot_id: "bot-1",
  app_name: "mstar",
  review_enabled: 1,
  follow_workspace_defaults: 1,
  last_reviewed_at: null,
  reviews_total: 0,
  reviews_7d: 0,
  blocked: false,
  blocked_reason: null,
};

function onboardingFetch(
  targetsResponse: () => Response,
  listRows: PullRequestRow[] = [],
): typeof fetch {
  const base = workspaceFetch([]);
  return (async (input: unknown) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname.endsWith("/api/targets")) return targetsResponse();
    if (url.pathname.endsWith("/api/pull-requests")) {
      return jsonResponse({ pull_requests: listRows, repos: [] });
    }
    return base(input as RequestInfo);
  }) as unknown as typeof fetch;
}

function onboardingBoot(slug: string, role: "owner" | "admin" | "member"): SpaBoot {
  return {
    locale: "en",
    login: "dana",
    name: "Dana",
    workspaceRef: slug,
    memberships: [{ id: slug, slug, name: slug, role, plan: "Free", planId: "free" }],
  };
}

describe("PrQueuePage zero-repository onboarding", () => {
  test("0 targets + admin keeps PageHeader above a centered Dawn Brass 3-step card with GitHub CTA (en and zh_CN)", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      clearQueryCache();
      const slug = `zero-admin-${locale}`;
      const boot: SpaBoot = { ...onboardingBoot(slug, "admin"), locale };
      const { container, unmount } = await mountView(
        createElement(PrQueuePage, { boot }),
        { fetch: onboardingFetch(() => jsonResponse({ targets: [] })), url: `http://localhost/dashboard/${slug}/prs` },
      );
      try {
        for (let i = 0; i < 15 && container.querySelector('[data-slot="zero-repo-onboarding"]') === null; i += 1) {
          await act(async () => Bun.sleep(0));
        }
        for (let tick = 0; tick < 6; tick += 1) await act(async () => Bun.sleep(0));
        const card = container.querySelector('[data-slot="zero-repo-onboarding"]');
        expect(card).not.toBeNull();
        expect(card?.textContent).toContain("Morning Star Inspector");
        expect(card?.textContent).not.toContain("mstar-inspector");
        expect(card?.querySelector("h2")?.textContent).toBe(t(locale, "pullRequests.zeroRepoTitle"));
        expect(card?.querySelectorAll("ol li").length).toBe(3);
        const stepNumbers = [...(card?.querySelectorAll('[data-slot="zero-repo-step-number"]') ?? [])];
        expect(stepNumbers).toHaveLength(3);
        for (const stepNumber of stepNumbers) {
          // Accent foreground keeps >= 4.5:1 contrast on the recessed step cell in light theme.
          expect(stepNumber.className).toContain("text-(--tone-accent-fg)");
          expect(stepNumber.className).not.toContain("text-(--brand-mark-gold)");
        }
        for (const key of [
          "zeroRepoStepApp",
          "zeroRepoStepAppDesc",
          "zeroRepoStepRepos",
          "zeroRepoStepReposDesc",
          "zeroRepoStepReview",
          "zeroRepoStepReviewDesc",
        ] as const) {
          expect(card?.textContent).toContain(t(locale, `pullRequests.${key}`));
        }
        const cta = card?.querySelector("a");
        expect(cta?.getAttribute("href")).toBe(`/dashboard/${slug}/repos`);
        expect(cta?.textContent?.trim()).toBe(t(locale, "pullRequests.zeroRepoCta"));
        expect(cta?.textContent).toContain("GitHub App");
        expect(cta?.querySelector("svg")).not.toBeNull();
        expect(card?.querySelector('[data-slot="zero-repo-readonly-notice"]')).toBeNull();

        // PageHeader stays; redundant 0-count filter bar and duplicate empty box are hidden.
        const header = container.querySelector('[data-slot="page-header"]');
        expect(header).not.toBeNull();
        expect(header?.querySelector("h1")?.textContent).toBe(t(locale, "pullRequests.queueTitle"));
        expect(header?.textContent).not.toContain(t(locale, "pullRequests.zeroRepoTitle"));
        expect(container.querySelector('[data-slot="pr-queue-stream"]')).toBeNull();
        expect(container.querySelector("[data-filter]")).toBeNull();
        expect(container.querySelectorAll('[data-slot="filter-count"]').length).toBe(0);
        expect(container.textContent ?? "").not.toContain(t(locale, "pullRequests.emptyTitle"));
      } finally {
        await unmount();
        clearQueryCache();
      }
    }
  });

  test("0 targets + plain member renders 3-step card with read-only guidance and no CTA (AppPullRequestsTab never mounts even on member 403)", async () => {
    clearQueryCache();
    const slug = "zero-member";
    const baseFetch = workspaceFetch([]);
    const memberForbiddenFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.endsWith("/api/targets")) return jsonResponse({ targets: [] });
      if (url.pathname.endsWith("/api/pull-requests")) {
        return jsonResponse({ error: "forbidden", code: "manager_required" }, 403);
      }
      return baseFetch(input, init);
    }) as typeof fetch;
    const { container, unmount } = await mountView(
      createElement(PrQueuePage, { boot: onboardingBoot(slug, "member") }),
      { fetch: memberForbiddenFetch, url: `http://localhost/dashboard/${slug}/prs` },
    );
    try {
      for (let i = 0; i < 15 && container.querySelector('[data-slot="zero-repo-readonly-notice"]') === null; i += 1) {
        await act(async () => Bun.sleep(0));
      }
      for (let tick = 0; tick < 8; tick += 1) await act(async () => Bun.sleep(0));
      const card = container.querySelector('[data-slot="zero-repo-onboarding"]');
      expect(card).not.toBeNull();
      expect(card?.querySelectorAll("ol li").length).toBe(3);
      expect(card?.textContent).toContain("Morning Star Inspector");
      const notice = container.querySelector('[data-slot="zero-repo-readonly-notice"]');
      expect(notice).not.toBeNull();
      expect(notice?.textContent).toContain(t("en", "pullRequests.zeroRepoReadonlyTitle"));
      expect(notice?.textContent).toContain(t("en", "pullRequests.zeroRepoReadonlyBody"));
      expect(container.querySelector('[data-slot="pr-queue-stream"]')).toBeNull();
      expect(container.querySelector("[data-filter]")).toBeNull();
      const header = container.querySelector('[data-slot="page-header"]');
      expect(header).not.toBeNull();
      expect(header?.querySelector("h1")?.textContent).toBe(t("en", "pullRequests.queueTitle"));
      expect(container.textContent ?? "").not.toContain(t("en", "pullRequests.emptyTitle"));
      expect(container.textContent ?? "").not.toContain(t("en", "pullRequests.forbiddenTitle"));
      expect(container.querySelector('a[href*="tab=settings"]')).toBeNull();
      expect(container.querySelectorAll("a").length).toBe(0);
      expect(container.querySelectorAll("button").length).toBe(0);
      expect(card?.textContent).not.toContain(t("en", "pullRequests.zeroRepoCta"));
    } finally {
      await unmount();
      clearQueryCache();
    }
  });

  test("deep-linked ?pr= keeps PR detail working even when repoCount is 0 (member and owner)", async () => {
    for (const role of ["member", "owner"] as const) {
      clearQueryCache();
      const slug = `zero-deep-${role}`;
      const { container, unmount } = await mountView(
        createElement(PrQueuePage, { boot: onboardingBoot(slug, role) }),
        {
          fetch: onboardingFetch(() => jsonResponse({ targets: [] })),
          url: `http://localhost/dashboard/${slug}/prs?pr=acme%2Fapi%2F418`,
        },
      );
      try {
        for (let tick = 0; tick < 10; tick += 1) await act(async () => Bun.sleep(0));
        expect(container.textContent ?? "").toContain("Deep linked PR");
        expect(container.querySelector('[data-slot="zero-repo-onboarding"]')).toBeNull();
        expect(container.querySelector('[data-slot="zero-repo-readonly-notice"]')).toBeNull();
      } finally {
        await unmount();
        clearQueryCache();
      }
    }
  });

  test("non-zero targets renders normal queue (and failed targets read never renders onboarding)", async () => {
    for (const [slug, fetchImpl] of [
      ["has-repos", onboardingFetch(() => jsonResponse({ targets: [TARGET_LIST_ROW] }), [LIST_ROW])],
      ["targets-fail", onboardingFetch(() => jsonResponse({ error: "boom" }, 500), [LIST_ROW])],
    ] as const) {
      clearQueryCache();
      const { container, win, unmount } = await mountView(
        createElement(PrQueuePage, { boot: onboardingBoot(slug, "owner") }),
        { fetch: fetchImpl, url: `http://localhost/dashboard/${slug}/prs` },
      );
      try {
        for (let i = 0; i < 15 && container.querySelector('[data-slot="pr-queue-stream"]') === null; i += 1) {
          await act(async () => Bun.sleep(0));
        }
        for (let tick = 0; tick < 6; tick += 1) await act(async () => Bun.sleep(0));
        expect(container.querySelector('[data-slot="zero-repo-onboarding"]')).toBeNull();
        expect(container.querySelector('[data-slot="zero-repo-readonly-notice"]')).toBeNull();
        expect(container.querySelector('[data-slot="page-header"]')).not.toBeNull();
        expect(container.querySelector('[data-slot="pr-queue-stream"]')).not.toBeNull();
        if (slug === "has-repos") {
          expect(container.textContent ?? "").toContain(LIST_ROW.title);
          expect(container.querySelector('[data-filter="all"]')).not.toBeNull();
        }
        expect(win.location.pathname).toBe(`/dashboard/${slug}/prs`);
      } finally {
        await unmount();
        clearQueryCache();
      }
    }
  });
});

describe("InsightsPage", () => {
  test("renders localized title and AppInsightsTab against the workspace scope URL with URL state", async () => {
    const calls: string[] = [];
    const { container, win, unmount } = await mountView(
      createElement(InsightsPage, { boot: BOOT }),
      {
        fetch: workspaceFetch(calls),
        url: "http://localhost/dashboard/acme/insights?window=7&repo=acme%2Fapi",
      },
    );
    try {
      expect(container.querySelector("h1")?.textContent).toBe(t("en", "nav.insights"));
      const summaryCalls = calls.filter((url) => url.includes("/api/insights/summary"));
      expect(summaryCalls.length).toBeGreaterThan(0);
      expect(summaryCalls[0]).toContain("/dashboard/acme/api/insights/summary");
      expect(summaryCalls[0]).not.toContain("/api/targets/");
      expect(summaryCalls[0]).toContain("window=7");
      expect(summaryCalls[0]).toContain("repo=acme%2Fapi");
      // trends is the default section: TokenUsageSection is not mounted and fetches nothing.
      expect(calls.some((url) => url.includes("/api/insights/token-usage?"))).toBe(false);

      const seg90 = [...container.querySelectorAll("button")].find(
        (b) => b.textContent === t("en", "insights.daysShort", { count: 90 }),
      );
      await press(win, seg90);
      expect(new URLSearchParams(win.location.search).get("window")).toBe("90");

      const tabButtons = [...container.querySelectorAll('[role="tab"]')];
      expect(tabButtons.map((tab) => tab.textContent)).toEqual([
        t("en", "insights.section.trends"),
        t("en", "insights.section.quality"),
        t("en", "insights.section.usage"),
      ]);
      const usageTab = tabButtons.find((tab) => tab.textContent === t("en", "insights.section.usage"));
      await press(win, usageTab);
      const usageParams = new URLSearchParams(win.location.search);
      expect(usageParams.get("section")).toBe("usage");
      expect(usageParams.get("window")).toBe("90");
      expect(usageParams.get("repo")).toBe("acme/api");
      expect(usageTab?.getAttribute("aria-selected")).toBe("true");
      expect(calls.some((url) => url.includes("/api/insights/token-usage?"))).toBe(true);

      const qualityTab = tabButtons.find((tab) => tab.textContent === t("en", "insights.section.quality"));
      await press(win, qualityTab);
      expect(new URLSearchParams(win.location.search).get("section")).toBe("quality");
      expect(new URLSearchParams(win.location.search).get("window")).toBe("90");
      expect(qualityTab?.getAttribute("aria-selected")).toBe("true");

      const trendsTab = tabButtons.find((tab) => tab.textContent === t("en", "insights.section.trends"));
      await press(win, trendsTab);
      expect(new URLSearchParams(win.location.search).get("section")).toBeNull();
      expect(new URLSearchParams(win.location.search).get("window")).toBe("90");
      expect(trendsTab?.getAttribute("aria-selected")).toBe("true");

      await act(async () => {
        win.history.replaceState(null, "", "/dashboard/acme/insights?window=30&section=usage");
        win.dispatchEvent(new win.Event("popstate"));
      });
      await act(async () => {});
      const latestSummary = calls.filter((url) => url.includes("/api/insights/summary")).pop();
      expect(latestSummary).toContain("window=30");
      expect(
        [...container.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === t("en", "insights.section.usage"))
          ?.getAttribute("aria-selected"),
      ).toBe("true");
    } finally {
      await unmount();
    }
  });
});
