import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { matchRoute } from "../../src/spa/router";
import { DashboardPage } from "../../src/spa/pages";
import { PrQueuePage } from "../../src/spa/pages/PrQueuePage";
import { InsightsPage } from "../../src/spa/pages/InsightsPage";
import { clearQueryCache } from "../../src/spa/query-cache";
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
      expect(calls.some((url) => url.includes("/api/insights/token-usage?"))).toBe(true);

      const seg90 = [...container.querySelectorAll("button")].find(
        (b) => b.textContent === t("en", "insights.daysShort", { count: 90 }),
      );
      await press(win, seg90);
      expect(new URLSearchParams(win.location.search).get("window")).toBe("90");

      await act(async () => {
        win.history.replaceState(null, "", "/dashboard/acme/insights?window=30");
        win.dispatchEvent(new win.Event("popstate"));
      });
      await act(async () => {});
      const latestSummary = calls.filter((url) => url.includes("/api/insights/summary")).pop();
      expect(latestSummary).toContain("window=30");
    } finally {
      await unmount();
    }
  });
});
