import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Element as DomElement, Window as DomWindow } from "happy-dom";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { TargetDetailPage } from "../../src/spa/pages/TargetsPage";
import { installDom } from "./dom";
import { press } from "./pull-request-fixtures";

const TARGET_PAYLOAD = {
  target: {
    target_id: "t-1",
    repo_owner: "acme",
    repo_name: "web",
    app_name: "Reviewer",
    app_id: null,
    app_avatar_url: null,
    review_enabled: 1,
    follow_workspace_defaults: 1,
    review_drafts: 0,
  },
  effective: {
    trigger_mode: "every_push",
    review_level: "default",
    check_min_score: 80,
    check_pass_verdicts: ["ship it"],
    check_pass_verdicts_readable: true,
    review_drafts: false,
    review_enabled: true,
  },
  defaults: {
    trigger_mode: "every_push",
    review_level: "default",
    check_min_score: 80,
    check_pass_verdicts: ["ship it"],
    check_pass_verdicts_readable: true,
    review_drafts: false,
    review_enabled: true,
  },
  overrides: {
    trigger_mode: false,
    review_level: false,
    check_min_score: false,
    check_pass_verdicts: false,
    review_drafts: false,
    review_enabled: false,
  },
};

const SUMMARY = {
  window_days: 7,
  reviews_total: 3,
  findings_by_severity: [{ severity: "must-fix", count: 1 }],
  verdict_distribution: [{ verdict: "approve", count: 3 }],
  weekly_trend: [],
  daily_trend: [],
  findings_distribution: [],
  repos: [],
  quality_metrics: {
    total_findings: 1,
    addressed_count: 1,
    dismissed_count: 0,
    open_count: 0,
    addressed_rate: 1,
    dismissal_rate: 0,
    by_merge_class: {},
    verified_fix_count: 1,
    non_fix_dismissal_count: 0,
    unverifiable_count: 0,
    unverifiable_by_reason: {},
    top_categories: [],
    hotspot_files: [],
    total_credit_micros: 0,
    cost_per_addressed_finding_micros: null,
    by_bot: [],
  },
};

const TOKEN_USAGE = {
  window_days: 7,
  buckets: [
    { provider: "ark", model: "deepseek-v4-flash", requests: 2, input: 120, cache_read: 10, cache_write: 0, output: 20, total: 150, cost_usd: 0.5 },
  ],
  total: { requests: 2, input: 120, cache_read: 10, cache_write: 0, output: 20, total: 150, cost_usd: 0.5 },
  attempts: 2,
  trend: {
    granularity: "day",
    buckets: [
      { bucket_start: "2026-08-17", requests: 2, input: 120, cache_read: 10, cache_write: 0, output: 20, total: 150, cost_usd: 0.5, attempts: 2 },
    ],
  },
};

const BOOT: SpaBoot = {
  locale: "en",
  login: "octocat",
  name: "Octocat",
  workspaceRef: "acme",
  memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Pro", planId: "pro" }],
};

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await act(async () => {});
}

async function mountDetail(container: DomElement): Promise<Root> {
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(createElement(TargetDetailPage, { boot: BOOT, targetId: "t-1" }));
  });
  for (let attempt = 0; attempt < 40 && container.querySelector("[data-section]") === null; attempt += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  }
  await settle();
  return root;
}

const innerTab = (container: DomElement, section: string): DomElement | null =>
  container.querySelector(`[role="tab"][data-section="${section}"]`);

const outerTab = (container: DomElement, label: string): DomElement | undefined =>
  [...container.querySelectorAll('[role="tab"]')]
    .filter((node) => node.getAttribute("data-section") === null)
    .find((node) => node.textContent === label);

async function click(win: DomWindow, node: DomElement | null | undefined): Promise<void> {
  expect(node).not.toBeNull();
  await press(win, node as unknown as Parameters<typeof press>[1]);
  await settle();
}

describe("SingleTargetDetailPage Insights URL state", () => {
  test("deep link, selection, reload, commitTab and popstate keep section/window/repo and outer tab in sync", async () => {
    const { win, cleanup } = installDom(
      "http://localhost/dashboard/acme/repos/t-1?tab=insights&section=usage&window=7&repo=acme%2Fother&custom=keep",
    );
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("token-usage")) return json(TOKEN_USAGE);
      if (url.includes("/insights/summary")) return json(SUMMARY);
      if (url.includes("/api/pull-requests")) return json({ pull_requests: [], repos: [] });
      if (url.includes("/api/targets/t-1")) return json(TARGET_PAYLOAD);
      return json({});
    }) as unknown as typeof fetch;

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const domContainer = container as unknown as DomElement;
    let root: Root | null = null;
    try {
      root = await mountDetail(domContainer);
      expect(innerTab(domContainer, "usage")?.getAttribute("aria-selected")).toBe("true");
      expect(domContainer.querySelector('[role="tabpanel"][id="insights-panel"]')?.id).toBe("insights-panel");
      expect(domContainer.querySelectorAll('[data-slot="token-usage-kpi"]').length).toBe(4);

      await click(win, innerTab(domContainer, "quality"));
      let params = new URLSearchParams(win.location.search);
      expect(innerTab(domContainer, "quality")?.getAttribute("aria-selected")).toBe("true");
      expect(params.get("tab")).toBe("insights");
      expect(params.get("section")).toBe("quality");
      expect(params.get("window")).toBe("7");
      expect(params.get("repo")).toBe("acme/other");
      expect(params.get("custom")).toBe("keep");

      await act(async () => root!.unmount());
      root = await mountDetail(domContainer);
      expect(innerTab(domContainer, "quality")?.getAttribute("aria-selected")).toBe("true");

      await act(async () => {
        win.history.pushState(null, "", "/dashboard/acme/repos/t-1?tab=insights&section=trends&window=90&custom=keep");
        win.dispatchEvent(new win.PopStateEvent("popstate"));
      });
      await settle();
      params = new URLSearchParams(win.location.search);
      expect(innerTab(domContainer, "trends")?.getAttribute("aria-selected")).toBe("true");
      expect(params.get("window")).toBe("90");

      await click(win, outerTab(domContainer, t("en", "targets.settings.heading")));
      params = new URLSearchParams(win.location.search);
      expect(outerTab(domContainer, t("en", "targets.settings.heading"))?.getAttribute("data-state")).toBe("active");
      expect(params.get("tab")).toBe("settings");
      expect(params.get("section")).toBe("trends");
      expect(params.get("window")).toBe("90");
      expect(params.get("custom")).toBe("keep");

      await act(async () => {
        win.history.pushState(null, "", "/dashboard/acme/repos/t-1?tab=settings&section=quality&window=7&custom=other");
        win.dispatchEvent(new win.PopStateEvent("popstate"));
      });
      await settle();
      expect(outerTab(domContainer, t("en", "targets.settings.heading"))?.getAttribute("data-state")).toBe("active");
      expect(innerTab(domContainer, "quality")?.getAttribute("aria-selected")).toBe("true");

      await click(win, outerTab(domContainer, t("en", "targets.tabPullRequests")));
      params = new URLSearchParams(win.location.search);
      expect(params.get("tab")).toBeNull();
      expect(params.get("section")).toBe("quality");
      expect(params.get("window")).toBe("7");
      expect(params.get("custom")).toBe("other");

      await click(win, outerTab(domContainer, t("en", "targets.tabInsights")));
      params = new URLSearchParams(win.location.search);
      expect(params.get("tab")).toBe("insights");
      expect(params.get("section")).toBe("quality");
      expect(params.get("window")).toBe("7");
    } finally {
      if (root !== null) await act(async () => root!.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("set insight filter → open PR → back and refresh never persist section/window/repo into PR URL", async () => {
    const { win, cleanup } = installDom(
      "http://localhost/dashboard/acme/repos/t-1?tab=insights&section=trends&window=7&repo=acme%2Fother",
    );
    const realFetch = globalThis.fetch;
    const prList = {
      pull_requests: [
        {
          number: 42,
          owner: "acme",
          repo: "web",
          title: "Fix retry",
          state: "open",
          head_sha: "abc1234",
          first_seen_at: "2026-12-28T00:00:00Z",
          last_seen_at: "2026-12-28T01:00:00Z",
          reviewing: { state: "none" },
          latest_review: null,
          failure_count: 0,
        },
      ],
      repos: ["acme/web"],
    };
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("token-usage")) return json(TOKEN_USAGE);
      if (url.includes("/insights/summary")) return json(SUMMARY);
      if (url.includes("pull-requests")) return json(prList);
      if (url.includes("/api/targets/t-1")) return json(TARGET_PAYLOAD);
      return json({});
    }) as unknown as typeof fetch;

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const domContainer = container as unknown as DomElement;
    const backButton = () =>
      [...domContainer.querySelectorAll("button")].find(
        (node) => node.textContent?.trim() === t("en", "pullRequests.backToList"),
      );
    const openPrRow = async () => {
      for (let i = 0; i < 20 && domContainer.querySelector("[data-row-key]") === null; i += 1) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
      }
      await click(win, domContainer.querySelector("[data-row-key]"));
    };
    const expectCleanPrUrl = () => {
      const params = new URLSearchParams(win.location.search);
      expect(params.get("pr")).toBe("acme/web/42");
      expect(params.get("section")).toBeNull();
      expect(params.get("window")).toBeNull();
      expect(params.get("repo")).toBeNull();
      expect(params.get("tab")).toBeNull();
      expect(params.get("custom")).toBeNull();
    };

    let root: Root | null = null;
    try {
      root = await mountDetail(domContainer);
      await click(win, innerTab(domContainer, "quality"));
      let params = new URLSearchParams(win.location.search);
      expect(params.get("section")).toBe("quality");
      expect(params.get("repo")).toBe("acme/other");

      await click(win, outerTab(domContainer, t("en", "targets.tabPullRequests")));
      await openPrRow();
      expectCleanPrUrl();
      expect(backButton()).toBeDefined();

      await click(win, backButton());
      expect(new URLSearchParams(win.location.search).get("pr")).toBeNull();
      expect(backButton()).toBeUndefined();
      expect(domContainer.querySelector("[data-row-key]")).not.toBeNull();

      // Reopen from clean PR URL and simulate refresh by remounting from window.location.
      await openPrRow();
      expectCleanPrUrl();
      await act(async () => root!.unmount());
      root = null;
      root = await mountDetail(domContainer);
      expectCleanPrUrl();
      expect(backButton()).toBeDefined();
    } finally {
      if (root !== null) await act(async () => root!.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    }
  });
});
