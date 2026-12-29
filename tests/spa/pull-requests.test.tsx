import { describe, expect, test } from "bun:test";
import { act, createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import {
  parsePullRequestList,
  pullRequestRefOf,
  scopedPullRequestsUrl,
  type AppDetailSearch,
  type PullRequestDetail,
  type PullRequestReviewing,
  type PullRequestRow,
  type ReadScope,
  type SettingsManagePayload,
  type SettingsPayload,
} from "../../src/spa/pages/data";
import { AppDetailView } from "../../src/spa/pages/AppDetailPage";
import { verdictTone } from "../../src/spa/pages/pullRequestDetailModel";
import {
  AppPullRequestsTab,
  PullRequestsListView,
  currentListRead,
  type ListRead,
} from "../../src/spa/pages/AppPullRequestsTab";
import { withMarkup } from "./dom";
import {
  DETAIL,
  ROW_HEAD,
  ROW_OPEN,
  jsonResponse,
  mountTabWithGatedFetch,
  mountView,
  press,
} from "./pull-request-fixtures";

const IDENTITY_APP = {
  github_slug: "demo",
  id: "app-demo",
  github_app_id: 1,
  status: "active",
  review_enabled: true,
  created_by: "mallory",
  created_at: "2026-01-01 00:00:00",
  github_name: "Demo",
  github_description: null,
  github_html_url: "https://github.com/apps/demo",
  github_avatar_url: null,
  github_metadata_synced_at: null,
};

const identityPayload: SettingsPayload = {
  can_manage: false,
  can_edit_chain: false,
  viewer_relation: "installed",
  workspace_id: "ws_0123456789abcdefghijkl",
  target_id: "rt-501",
  blocked: false as const,
  blocked_reason: null,
  app: IDENTITY_APP,
};

const managePayload: SettingsManagePayload = {
  ...identityPayload,
  can_manage: true,
  blocked: false,
  blocked_reason: null,
  target_id: "rt-501",
  installation: null,
  app: {
    ...IDENTITY_APP,
    last_webhook_at: null,
    scope: "owned" as const,
    sandbox_image_id: "omp",
    review_trigger_mode: "every_push" as const,
    review_level: null,
    default_review_level: "default" as const,
    github_visibility: "unknown" as const,
  },
  check_gate: { min_score: 80, pass_verdicts: ["ship it"] },
  keys: [],
  model_chain: null,
  model_roles: {},
  model_chains: [],
  custom_providers: [],
  configured_providers: [],
  provider_catalog_version: "fixture-catalog",
  provider_eligibility: {},
  model_role_ids: [],
  custom_provider_api_ids: [],
  sandbox_images: [{ id: "omp", enabled: true }],
  installations: [],
};

const search = { tab: "settings" as const, window: "30" as const, repo: "", pr: "" };
const noReload = async () => true;
const noSearch = () => {};

function renderDetail(payload: SettingsPayload) {
  return renderToStaticMarkup(
    createElement(AppDetailView, {
      locale: "en",
      appId: "1",
      payload,
      notice: null,
      search,
      onReload: noReload,
      onSearch: noSearch,
    }),
  );
}

const ROW_CLOSED: PullRequestRow = {
  number: 7,
  owner: "acme",
  repo: "api",
  title: "Revert the cache change",
  state: "closed",
  head_sha: "ccc333ddd444",
  first_seen_at: "2026-10-20 08:00:00",
  last_seen_at: "2026-10-25 10:00:00",
  reviewing: { state: "none" },
  latest_review: null,
  failure_count: 2,
};

const DETAIL_B: PullRequestDetail = {
  pull_request: { ...ROW_HEAD, number: 9, title: "Bump the dependencies" },
  counts: { findings: 0, reviews: 0, failures: 0, must_fix: 0 },
  latest_review: null,
};

describe("tab shell rendering (static SSR)", () => {
  test("the App detail hosts neither the ledger nor its trigger — the repository detail owns them", async () => {
    for (const payload of [managePayload, identityPayload]) {
      const tabNames = await withMarkup(renderDetail(payload), (container) =>
        [...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent ?? ""),
      );
      expect(tabNames).not.toContain(t("en", "targets.tabPullRequests"));
      expect(renderDetail(payload)).not.toContain(t("en", "pullRequests.columnPr"));
    }
  });
});

describe("pull requests list face (static SSR)", () => {
  test("a row renders the PR title, state pill and latest verdict", () => {
    const markup = renderToStaticMarkup(
      createElement(PullRequestsListView, { locale: "en", rows: [ROW_OPEN, ROW_CLOSED], onOpen: noSearch }),
    );
    expect(markup).toContain("#42");
    expect(markup).toContain("Add the export button");
    expect(markup).toContain("acme/web");
    expect(markup).toContain(t("en", "pullRequests.state.closed"));
    expect(markup).toContain(t("en", "pullRequests.verdictShipIt"));
    expect(markup).toContain("Revert the cache change");
    expect(markup).toContain(t("en", "pullRequests.columnFailures"));
    expect(markup).toContain('data-group="ready"');
    expect(markup).toContain('data-group="done"');
    expect(markup).not.toContain('data-group="attention"');
  });

  test("display verdict strings map to their semantic tones and render tone classes in the verdict cell", async () => {
    expect(verdictTone("ship it")).toBe("success");
    expect(verdictTone("Ship It")).toBe("success");
    expect(verdictTone("Pass")).toBe("success");
    expect(verdictTone("Fix Prompt")).toBe("warn");
    expect(verdictTone("needs fixes")).toBe("danger");
    expect(verdictTone("request_changes")).toBe("danger");
    expect(verdictTone("blocked")).toBe("danger");
    expect(verdictTone("incomplete")).toBe("danger");
    expect(verdictTone("comment")).toBe("neutral");
    expect(verdictTone("94 · Ship It")).toBe("success");
    expect(verdictTone("54 · Fix Prompt")).toBe("danger");
    expect(verdictTone("82 · Pass")).toBe("success");
    expect(verdictTone("76 · Fix Prompt")).toBe("warn");

    const expectedClasses: readonly (readonly [string, string, string?])[] = [
      ["Ship It", "text-(--tone-success-fg)", "Ship it"],
      ["Pass", "text-(--tone-success-fg)"],
      ["Fix Prompt", "text-(--tone-warn-fg)"],
      ["needs fixes", "text-(--tone-danger-fg)", "Needs fixes"],
      ["comment", "text-(--text-secondary)"],
      ["94 · Ship It", "text-(--tone-success-fg)"],
      ["54 · Fix Prompt", "text-(--tone-danger-fg)"],
      ["82 · Pass", "text-(--tone-success-fg)"],
      ["76 · Fix Prompt", "text-(--tone-warn-fg)"],
    ];
    const rows = expectedClasses.map(([verdict], index) => ({
      ...ROW_OPEN,
      number: 100 + index,
      title: `Row for ${verdict}`,
      latest_review: { verdict, reviewed_at: ROW_OPEN.last_seen_at },
    }));
      const markup = renderToStaticMarkup(
        createElement(PullRequestsListView, { locale: "en", rows, onOpen: noSearch }),
      );
      await withMarkup(markup, (container) => {
        for (const [verdict, toneClass, expectedLabel] of expectedClasses) {
          const rowEl = [...container.querySelectorAll("[data-row-key]")].find((el) =>
            (el.textContent ?? "").includes(`Row for ${verdict}`),
          );
          const verdictEl = rowEl?.querySelector('[data-slot="queue-verdict"]');
          expect(verdictEl?.textContent).toBe(expectedLabel ?? verdict);
          expect(verdictEl?.className).toContain(toneClass);
        }
      });
  });

  test("the empty state renders when the scope has seen no PR yet", () => {
    const markup = renderToStaticMarkup(
      createElement(PullRequestsListView, { locale: "en", rows: [], onOpen: noSearch }),
    );
    expect(markup).toContain(t("en", "pullRequests.emptyTitle"));
    expect(markup).not.toContain('data-slot="empty-state-description"');
    expect(markup).not.toContain("Every pull request your GitHub App receives shows up here.");
    expect(markup).not.toContain("<table");
  });
});

describe("reviewing-now indicator on the list row (p1)", () => {
  const ACQUIRED_AT = new Date(Date.now() - 5 * 60_000).toISOString();

  const inspectRow = (
    reviewing: PullRequestReviewing,
    check: (row: HTMLElement) => void,
  ): Promise<void> =>
    withMarkup(
      renderToStaticMarkup(
        createElement(PullRequestsListView, {
          locale: "en",
          rows: [{ ...ROW_OPEN, reviewing }],
          onOpen: noSearch,
        }),
      ),
      (container) => {
        const row = container.querySelector("[data-row-key]") as HTMLElement | null;
        expect(row).not.toBeNull();
        check(row!);
      },
    );

  test("a live lock paints the amber Re-verifying pill on line 1 with no duplicate status badge", () =>
    inspectRow({ state: "live", head_sha: "abc1234def567", acquired_at: ACQUIRED_AT }, (row) => {
      const pill = row.querySelector('[data-slot="queue-reverify"]') as HTMLElement | null;
      expect(pill).not.toBeNull();
      expect(pill?.textContent).toBe(t("en", "pullRequests.reverifyBadge"));
      expect(pill?.className).toContain("bg-(--tone-warn-bg)");
      expect(row.querySelector('[data-slot="status-badge"]')).toBeNull();
      expect(row.querySelector('[data-slot="queue-state-icon"]')).toBeNull();
    }));

  test("no live lock paints no Re-verifying pill and no reviewing badge", () =>
    inspectRow({ state: "none" }, (row) => {
      expect(row.querySelector('[data-slot="queue-reverify"]')).toBeNull();
      expect(row.querySelector('[data-slot="status-badge"]')).toBeNull();
    }));

  test("an unreadable inflight read paints unknown — not Re-verifying", () =>
    inspectRow({ state: "unknown" }, (row) => {
      expect(row.querySelector('[data-slot="queue-reverify"]')).toBeNull();
      const badge = row.querySelector('[data-slot="status-badge"]') as HTMLElement | null;
      expect(badge?.textContent).toBe(t("en", "pullRequests.reviewingUnknown"));
      expect(badge?.getAttribute("data-tone")).toBe("neutral");
    }));
});

describe("pull requests data plane (pure helpers)", () => {
  test("the list URL is base-prefixed and addresses the scope, not an App", () => {
    expect(scopedPullRequestsUrl("/dashboard", { kind: "target", targetId: "1" })).toBe(
      "/dashboard/api/targets/1/pull-requests",
    );
    expect(scopedPullRequestsUrl("/dashboard/acme", { kind: "target", targetId: "12345" })).toBe(
      "/dashboard/acme/api/targets/12345/pull-requests",
    );
    expect(scopedPullRequestsUrl("/dashboard", { kind: "workspace" })).toBe(
      "/dashboard/api/pull-requests",
    );
    for (const url of [
      scopedPullRequestsUrl("/dashboard", { kind: "target", targetId: "1" }),
      scopedPullRequestsUrl("/dashboard", { kind: "workspace" }),
    ]) {
      expect(url).not.toContain("/api/apps/");
    }
  });

  test("a selected repository becomes a request parameter, encoded", () => {
    expect(scopedPullRequestsUrl("/dashboard", { kind: "target", targetId: "1" }, "acme/web")).toBe(
      "/dashboard/api/targets/1/pull-requests?repo=acme%2Fweb",
    );
    expect(scopedPullRequestsUrl("/dashboard", { kind: "target", targetId: "1" })).toBe(
      "/dashboard/api/targets/1/pull-requests",
    );
  });

  test("a ledger read stamped for another scope derives to a clean loading face", () => {
    const targetOne: ListRead = {
      scope: "target:1",
      url: "/dashboard/api/targets/1/pull-requests",
      rows: [ROW_OPEN],
      repos: ["acme/web"],
      kind: "ok",
    };
    expect(currentListRead(targetOne, "target:2", targetOne.url)).toEqual({
      scope: "target:2",
      url: targetOne.url,
      rows: null,
      repos: null,
      kind: "loading",
    });
    expect(currentListRead(targetOne, "target:1", targetOne.url)).toBe(targetOne);
    expect(currentListRead(targetOne, "target:1", "/dashboard/api/targets/1/pull-requests?repo=acme%2Fweb")).toEqual({
      scope: "target:1",
      url: "/dashboard/api/targets/1/pull-requests?repo=acme%2Fweb",
      rows: null,
      repos: ["acme/web"],
      kind: "loading",
    });
    expect(currentListRead(targetOne, "workspace", targetOne.url).rows).toBeNull();
    expect(
      currentListRead(
        { scope: "target:1", url: targetOne.url, rows: null, repos: null, kind: "error" },
        "target:2",
        targetOne.url,
      ),
    ).toEqual({
      scope: "target:2",
      url: targetOne.url,
      rows: null,
      repos: null,
      kind: "loading",
    });
  });

  test("a same-scope URL change resets rows but keeps the repository vocabulary", () => {
    const ok: ListRead = {
      scope: "target:1",
      url: "/dashboard/api/targets/1/pull-requests",
      rows: [ROW_OPEN],
      repos: ["acme/api", "acme/web"],
      kind: "ok",
    };
    expect(
      currentListRead(ok, "target:1", "/dashboard/api/targets/1/pull-requests?repo=acme%2Fapi"),
    ).toEqual({
      scope: "target:1",
      url: "/dashboard/api/targets/1/pull-requests?repo=acme%2Fapi",
      rows: null,
      repos: ["acme/api", "acme/web"],
      kind: "loading",
    });
    // Another scope owns another toolbar: nothing carries across.
    expect(
      currentListRead(ok, "target:2", "/dashboard/api/targets/1/pull-requests?repo=acme%2Fapi"),
    ).toEqual({
      scope: "target:2",
      url: "/dashboard/api/targets/1/pull-requests?repo=acme%2Fapi",
      rows: null,
      repos: null,
      kind: "loading",
    });
  });

  test("pullRequestRefOf validates the pr param shape and rejects dot segments", () => {
    expect(pullRequestRefOf("acme/web/42")).toEqual({ owner: "acme", repo: "web", number: 42 });
    expect(pullRequestRefOf("42")).toBeNull();
    expect(pullRequestRefOf("acme/web/abc")).toBeNull();
    expect(pullRequestRefOf("/web/42")).toBeNull();
    expect(pullRequestRefOf("../settings/1")).toBeNull();
    expect(pullRequestRefOf("acme/../1")).toBeNull();
  });

  test("the list parser coerces a drifted row instead of blanking the list (QC)", () => {
    expect(parsePullRequestList({ pull_requests: [ROW_OPEN] })).toEqual({
      rows: [ROW_OPEN],
      repos: [],
    });
    const drifted = { ...ROW_OPEN, title: null, head_sha: undefined, state: "draft" };
    expect(parsePullRequestList({ pull_requests: [drifted] })).toEqual({
      rows: [{ ...ROW_OPEN, title: "", head_sha: "", state: "open" }],
      repos: [],
    });
    const noAddress = { ...ROW_OPEN, owner: null };
    expect(parsePullRequestList({ pull_requests: [noAddress, ROW_CLOSED] })).toEqual({
      rows: [ROW_CLOSED],
      repos: [],
    });
    expect(
      parsePullRequestList({ pull_requests: [{ ...ROW_OPEN, latest_review: "ship it" }] }),
    ).toEqual({ rows: [{ ...ROW_OPEN, latest_review: null }], repos: [] });
    expect(parsePullRequestList({})).toBeNull();
  });

  test("the list parser carries the payload's repository option set, strings only", () => {
    const parsed = parsePullRequestList({
      pull_requests: [ROW_OPEN],
      repos: ["acme/web", "acme/api", 7, null, { owner: "x" }],
    });
    expect(parsed?.repos).toEqual(["acme/web", "acme/api"]);
    expect(parsePullRequestList({ pull_requests: [ROW_OPEN] })?.repos).toEqual([]);
  });

  test("a null title on one row still returns the other rows", () => {
    const parsed = parsePullRequestList({ pull_requests: [{ ...ROW_OPEN, title: null }, ROW_CLOSED] });
    expect(parsed?.rows).toHaveLength(2);
    expect(parsed?.rows[0]?.title).toBe("");
    expect(parsed?.rows[1]).toEqual(ROW_CLOSED);
  });
});

describe("pull requests tab (mounted)", () => {
  test("the workspace scope reads every repository and an empty workspace is the empty state, not an error", async () => {
    const calls: string[] = [];
    const { container, unmount } = await mountView(
      createElement(AppPullRequestsTab, {
        locale: "en",
        scope: { kind: "workspace" },
        search: { tab: "settings", window: "30", repo: "", pr: "" },
        onSearch: () => {},
      }),
      {
        fetch: (async (input: unknown) => {
          calls.push(String(input));
          return jsonResponse({ pull_requests: [], repos: [] });
        }) as unknown as typeof fetch,
      },
    );
    try {
      expect(calls).toEqual(["/dashboard/api/pull-requests"]);
      expect(container.textContent ?? "").toContain(t("en", "pullRequests.emptyTitle"));
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await unmount();
    }
  });

  test("a workspace-scope 403 links to workspace Review configuration; a target-scope 403 links to target settings", async () => {
    const workspaceView = await mountView(
      createElement(AppPullRequestsTab, {
        locale: "en",
        scope: { kind: "workspace" },
        search: { tab: "settings", window: "30", repo: "", pr: "" },
        onSearch: () => {},
      }),
      {
        fetch: (async () =>
          jsonResponse({ error: "forbidden" }, 403)) as unknown as typeof fetch,
        url: "http://localhost/dashboard/acme-403-ws/prs",
      },
    );
    try {
      const link = [...workspaceView.container.querySelectorAll("a")].find(
        (node) => node.textContent === t("en", "pullRequests.openReviewConfig"),
      );
      expect(link?.getAttribute("href")).toBe(
        "/dashboard/acme-403-ws/settings?tab=review-policy",
      );
    } finally {
      await workspaceView.unmount();
    }

    const targetView = await mountView(
      createElement(AppPullRequestsTab, {
        locale: "en",
        scope: { kind: "target", targetId: "tgt-403-unique" },
        search: { tab: "settings", window: "30", repo: "", pr: "" },
        onSearch: () => {},
      }),
      {
        fetch: (async () =>
          jsonResponse({ error: "forbidden" }, 403)) as unknown as typeof fetch,
        url: "http://localhost/dashboard/acme/repos/tgt-403-unique",
      },
    );
    try {
      const link = [...targetView.container.querySelectorAll("a")].find(
        (node) => node.textContent === t("en", "pullRequests.openReviewConfig"),
      );
      expect(link?.getAttribute("href")).toBe(
        "/dashboard/acme/repos/tgt-403-unique?tab=settings",
      );
    } finally {
      await targetView.unmount();
    }
  });

  test("the failure cell carries the row's failure count", async () => {
    const { container, unmount } = await mountView(
      createElement(PullRequestsListView, { locale: "en", rows: [ROW_OPEN, ROW_CLOSED], onOpen: noSearch }),
    );
    try {
      const row = [...container.querySelectorAll("[data-row-key]")].find((el) =>
        (el.textContent ?? "").includes("Revert the cache change"),
      );
      expect(row?.querySelector('[data-slot="queue-failures"]')?.textContent?.trim()).toBe(
        t("en", "pullRequests.failureCountBadge", { count: 2 }),
      );
    } finally {
      await unmount();
    }
  });

  test("a press on a PR's title opens it once; the rest of the row still opens it", async () => {
    const opened: PullRequestRow[] = [];
    const { container, win, unmount } = await mountView(
      createElement(PullRequestsListView, {
        locale: "en",
        rows: [ROW_OPEN],
        onOpen: (row) => opened.push(row),
      }),
    );
    try {
      const row = container.querySelector("[data-row-key]");
      const title = [...(row?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent === ROW_OPEN.title,
      );
      await press(win, title);
      expect(opened).toEqual([ROW_OPEN]);
      await press(win, row?.querySelector('[data-slot="queue-verdict"]'));
      expect(opened).toEqual([ROW_OPEN, ROW_OPEN]);
    } finally {
      await unmount();
    }
  });

  test("AppPullRequestsTab renders PrQueueStream on the list branch and dispatches pull-requests-updated on refresh", async () => {
    const { container, win, fetches, resolve, unmount } = await mountTabWithGatedFetch("");
    let updatedEvents = 0;
    const onUpdated = () => { updatedEvents += 1; };
    win.addEventListener("mstar:pull-requests-updated", onUpdated);
    try {
      await act(async () =>
        resolve("/pull-requests", jsonResponse({ pull_requests: [ROW_OPEN], repos: ["acme/web"] })),
      );
      await act(async () => {});
      expect(container.querySelector('[data-slot="pr-queue-stream"]')).not.toBeNull();
      expect(container.querySelector('[data-row-key="acme/web/42"]')).not.toBeNull();

      await press(
        win,
        [...container.querySelectorAll("button")].find(
          (button) => button.getAttribute("aria-label") === t("en", "pullRequests.refreshAria"),
        ),
      );
      await act(async () => resolve("/pull-requests", jsonResponse({ pull_requests: [ROW_OPEN] })));
      await act(async () => {});
      expect(fetches.filter((url) => url.endsWith("/pull-requests")).length).toBe(2);
      expect(updatedEvents).toBe(1);
    } finally {
      win.removeEventListener("mstar:pull-requests-updated", onUpdated);
      await unmount();
    }
  });

  test("switching PRs never shows the previous PR's data; a failed fetch renders the error face with a retry (S2)", async () => {
    const { container, text, win, rerender, resolve, unmount } = await mountTabWithGatedFetch("acme/web/1");
    try {
      await act(async () => {
        resolve("/pull-requests/acme/web/1", jsonResponse(DETAIL));
      });
      await act(async () => {});
      expect(text()).toContain("Fix the login flow");

      await rerender("acme/web/2");
      expect(text()).not.toContain("Fix the login flow");
      expect(text()).toContain(t("en", "common.loading"));

      await act(async () => {
        resolve("/pull-requests/acme/web/2", new Response("boom", { status: 500 }));
      });
      await act(async () => {});
      expect(text()).not.toContain("Fix the login flow");
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(text()).toContain(t("en", "common.loadFailed"));
      const retry = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === t("en", "common.retry"),
      );
      expect(retry).toBeDefined();

      await press(win, retry);
      await act(async () => {
        resolve("/pull-requests/acme/web/2", jsonResponse(DETAIL_B));
      });
      await act(async () => {});
      expect(text()).toContain("Bump the dependencies");
      expect(text()).not.toContain("Fix the login flow");
    } finally {
      await unmount();
    }
  });

  test("a failed read for A leaves no error on B's transition frame (N1)", async () => {
    const { container, text, rerender, resolve, unmount } = await mountTabWithGatedFetch("acme/web/1");
    try {
      await act(async () => {
        resolve("/pull-requests/acme/web/1", new Response("boom", { status: 500 }));
      });
      await act(async () => {});
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(text()).toContain(t("en", "common.loadFailed"));

      await rerender("acme/web/2");
      expect(text()).toContain(t("en", "common.loading"));
      expect(text()).not.toContain(t("en", "common.loadFailed"));
      expect(container.querySelector('[role="alert"]')).toBeNull();

      await act(async () => {
        resolve("/pull-requests/acme/web/2", jsonResponse(DETAIL_B));
      });
      await act(async () => {});
      expect(text()).toContain("Bump the dependencies");
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await unmount();
    }
  });

  test("a parent re-render for the same PR neither refetches nor re-flashes loading (S3)", async () => {
    const { fetches, text, rerender, resolve, unmount } = await mountTabWithGatedFetch("acme/web/1");
    try {
      await act(async () => resolve("/pull-requests/acme/web/1", jsonResponse(DETAIL)));
      await act(async () => {});
      expect(fetches).toHaveLength(1);
      expect(text()).toContain("Fix the login flow");

      await rerender("acme/web/1");
      expect(fetches).toHaveLength(1);
      expect(text()).toContain("Fix the login flow");
      expect(text()).not.toContain(t("en", "common.loading"));
    } finally {
      await unmount();
    }
  });

  test("a deep link reads only the detail; closing it issues the list read once (S4)", async () => {
    const { container, fetches, text, win, resolve, unmount } = await mountTabWithGatedFetch("acme/web/133");
    const listReads = () => fetches.filter((url) => url.endsWith("/pull-requests"));
    try {
      await act(async () => resolve("/pull-requests/acme/web/133", jsonResponse(DETAIL)));
      await act(async () => {});
      expect(text()).toContain("Fix the login flow");
      expect(listReads()).toHaveLength(0);

      await press(
        win,
        [...container.querySelectorAll("button")].find(
          (button) => button.textContent === t("en", "pullRequests.backToList"),
        ),
      );
      expect(listReads()).toHaveLength(1);
      await act(async () => resolve("/pull-requests", jsonResponse({ pull_requests: [ROW_OPEN] })));
      await act(async () => {});
      expect(text()).toContain("Add the export button");
    } finally {
      await unmount();
    }
  });

  test("switching targets never paints the previous target's ledger while the new read is pending", async () => {
    const { container, fetches, text, switchTarget, resolve, unmount } = await mountTabWithGatedFetch("");
    try {
      await act(async () =>
        resolve("/targets/1/pull-requests", jsonResponse({ pull_requests: [ROW_OPEN] })),
      );
      await act(async () => {});
      expect(text()).toContain("Add the export button");

      await switchTarget("2");
      const listReads = () => fetches.filter((url) => url.endsWith("/pull-requests"));
      expect(listReads()).toHaveLength(2);
      expect(listReads()[1]).toContain("/targets/2/");
      expect(text()).not.toContain("Add the export button");
      expect(text()).toContain(t("en", "common.loading"));
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector("table")).toBeNull();

      await act(async () =>
        resolve("/targets/2/pull-requests", jsonResponse({ pull_requests: [ROW_CLOSED] })),
      );
      await act(async () => {});
      expect(text()).toContain("Revert the cache change");
      expect(text()).not.toContain("Add the export button");
    } finally {
      await unmount();
    }
  });

  test("the toolbar offers payload repos absent from the window; a selection drives the request, all returns to it, refresh keeps the filter", async () => {
    const { container, fetches, win, resolve, unmount } = await mountTabWithGatedFetch("", "workspace");
    const repoParamReads = () => fetches.filter((url) => url.includes("repo=acme%2Fapi"));
    const unfilteredReads = () => fetches.filter((url) => url.endsWith("/pull-requests"));
    const openOptions = async () => {
      await press(win, container.querySelector('[role="combobox"]'));
      return [...win.document.querySelectorAll('[role="option"]')];
    };
    const payload = { pull_requests: [ROW_OPEN], repos: ["acme/api", "acme/web"] };
    try {
      await act(async () => resolve("/pull-requests", jsonResponse(payload)));
      await act(async () => {});
      expect(unfilteredReads()).toHaveLength(1);

      const options = await openOptions();
      expect(options.map((option) => option.textContent)).toEqual([
        t("en", "pullRequests.filterRepoAll"),
        "acme/api",
        "acme/web",
      ]);

      await press(win, options.find((option) => option.textContent === "acme/api") as unknown as Element);
      expect(repoParamReads()).toHaveLength(1);
      await act(async () =>
        resolve("repo=acme%2Fapi", jsonResponse({ pull_requests: [ROW_CLOSED], repos: ["acme/api", "acme/web"] })),
      );
      await act(async () => {});
      expect(container.textContent ?? "").toContain("Revert the cache change");
      expect(container.textContent ?? "").not.toContain("Add the export button");

      await press(
        win,
        [...container.querySelectorAll("button")].find(
          (button) => button.getAttribute("aria-label") === t("en", "pullRequests.refreshAria"),
        ),
      );
      expect(repoParamReads()).toHaveLength(2);
      await act(async () =>
        resolve("repo=acme%2Fapi", jsonResponse({ pull_requests: [ROW_CLOSED], repos: ["acme/api", "acme/web"] })),
      );
      await act(async () => {});
      expect(container.textContent ?? "").toContain("Revert the cache change");

      const allOptions = await openOptions();
      await press(win, allOptions[0] as unknown as Element);
      // The unfiltered list is still warm: no new read, and its row is back.
      expect(unfilteredReads()).toHaveLength(1);
      await act(async () => {});
      expect(container.textContent ?? "").toContain("Add the export button");
    } finally {
      await unmount();
    }
  });

  test("a failed new repository filter never relabels the previous rows", async () => {
    const { container, text, win, resolve, unmount } = await mountTabWithGatedFetch("", "workspace");
    try {
      await act(async () =>
        resolve("/pull-requests", jsonResponse({ pull_requests: [ROW_OPEN], repos: ["acme/api", "acme/web"] })),
      );
      await act(async () => {});
      expect(text()).toContain("Add the export button");

      await press(win, container.querySelector('[role="combobox"]'));
      const option = [...win.document.querySelectorAll('[role="option"]')].find(
        (row) => row.textContent === "acme/api",
      );
      await press(win, option as unknown as Element);
      await act(async () => resolve("repo=acme%2Fapi", new Response("boom", { status: 500 })));
      await act(async () => {});

      expect(text()).toContain(t("en", "common.loadFailed"));
      expect(text()).not.toContain("Add the export button");
      expect(text()).not.toContain(t("en", "pullRequests.emptyTitle"));
      expect(container.querySelectorAll("[data-row-key]")).toHaveLength(0);
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
    } finally {
      await unmount();
    }
  });

  test("a cold list read failure shows ErrorState with retry and never the empty queue or rows", async () => {
    const { container, text, resolve, unmount } = await mountTabWithGatedFetch("");
    try {
      await act(async () => resolve("/pull-requests", new Response("boom", { status: 500 })));
      await act(async () => {});
      expect(container.querySelector('[data-slot="error-state"]')).not.toBeNull();
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(text()).toContain(t("en", "common.loadFailed"));
      expect(text()).not.toContain(t("en", "pullRequests.emptyTitle"));
      expect(container.querySelectorAll("[data-row-key]")).toHaveLength(0);
      expect(
        [...container.querySelectorAll("button")].some(
          (button) => button.textContent === t("en", "common.retry"),
        ),
      ).toBe(true);
      expect(container.querySelector('[role="combobox"]')).toBeNull();
    } finally {
      await unmount();
    }
  });

  test("PullRequestsListView filters rows by its repo Select and omits a no-op refresh button", async () => {
    const { container, win, unmount } = await mountView(
      createElement(PullRequestsListView, {
        locale: "en",
        rows: [ROW_OPEN, ROW_CLOSED],
        onOpen: noSearch,
      }),
    );
    try {
      expect(
        [...container.querySelectorAll("button")].some(
          (button) => button.getAttribute("aria-label") === t("en", "pullRequests.refreshAria"),
        ),
      ).toBe(false);
      expect(container.querySelectorAll("[data-row-key]")).toHaveLength(2);

      await press(win, container.querySelector('[role="combobox"]'));
      const option = [...win.document.querySelectorAll('[role="option"]')].find(
        (row) => row.textContent === "acme/api",
      );
      await press(win, option as unknown as Element);

      const keys = [...container.querySelectorAll("[data-row-key]")].map((el) =>
        el.getAttribute("data-row-key"),
      );
      expect(keys).toEqual(["acme/api/7"]);
      expect(container.textContent ?? "").toContain("Revert the cache change");
      expect(container.textContent ?? "").not.toContain("Add the export button");
    } finally {
      await unmount();
    }
  });

  test("a failed filtered read keeps the toolbar reachable; choosing all re-reads unfiltered", async () => {
    const { container, fetches, win, resolve, unmount } = await mountTabWithGatedFetch("", "workspace");
    const repoParamReads = () => fetches.filter((url) => url.includes("repo=acme%2Fapi"));
    const unfilteredReads = () => fetches.filter((url) => url.endsWith("/pull-requests"));
    const payload = { pull_requests: [ROW_OPEN], repos: ["acme/api", "acme/web"] };
    try {
      await act(async () => resolve("/pull-requests", jsonResponse(payload)));
      await act(async () => {});
      expect(unfilteredReads()).toHaveLength(1);

      await press(win, container.querySelector('[role="combobox"]'));
      const option = [...win.document.querySelectorAll('[role="option"]')].find(
        (row) => row.textContent === "acme/api",
      );
      await press(win, option as unknown as Element);
      expect(repoParamReads()).toHaveLength(1);
      await act(async () => resolve("repo=acme%2Fapi", new Response("boom", { status: 500 })));
      await act(async () => {});
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(container.querySelector('[role="combobox"]')).not.toBeNull();
      const refresh = [...container.querySelectorAll("button")].find(
        (button) => button.getAttribute("aria-label") === t("en", "pullRequests.refreshAria"),
      );
      expect(refresh).toBeDefined();
      expect((refresh as HTMLButtonElement | undefined)?.disabled).toBe(false);

      await press(win, container.querySelector('[role="combobox"]'));
      const options = [...win.document.querySelectorAll('[role="option"]')];
      expect(options.map((row) => row.textContent)).toEqual([
        t("en", "pullRequests.filterRepoAll"),
        "acme/api",
        "acme/web",
      ]);
      await press(win, options[0] as unknown as Element);
      // The unfiltered list is still warm: no new read, and its row is back.
      expect(unfilteredReads()).toHaveLength(1);
      await act(async () => {});
      expect(container.textContent ?? "").toContain("Add the export button");
    } finally {
      await unmount();
    }
  });

  test("a filter change keeps every repository option while its read is in flight", async () => {
    const { container, win, resolve, unmount } = await mountTabWithGatedFetch("", "workspace");
    const payload = { pull_requests: [ROW_OPEN], repos: ["acme/api", "acme/web"] };
    const openOptions = async (): Promise<Array<string | null>> => {
      await press(win, container.querySelector('[role="combobox"]'));
      return [...win.document.querySelectorAll('[role="option"]')].map((option) => option.textContent);
    };
    try {
      await act(async () => resolve("/pull-requests", jsonResponse(payload)));
      await act(async () => {});
      const options = await openOptions();
      expect(options).toEqual([
        t("en", "pullRequests.filterRepoAll"),
        "acme/api",
        "acme/web",
      ]);
      await press(
        win,
        [...win.document.querySelectorAll('[role="option"]')].find(
          (option) => option.textContent === "acme/api",
        ) as unknown as Element,
      );

      // The filtered read is still gated: the toolbar keeps the scope's set
      // while the rows have already been reset for the new request.
      const inFlight = await openOptions();
      expect(inFlight).toEqual([
        t("en", "pullRequests.filterRepoAll"),
        "acme/api",
        "acme/web",
      ]);
      expect(container.textContent ?? "").toContain(t("en", "common.loading"));
      expect(container.textContent ?? "").not.toContain("Add the export button");

      await act(async () =>
        resolve("repo=acme%2Fapi", jsonResponse({ pull_requests: [ROW_CLOSED], repos: ["acme/api", "acme/web"] })),
      );
      await act(async () => {});
      expect(container.textContent ?? "").toContain("Revert the cache change");
      expect(container.textContent ?? "").not.toContain("Add the export button");
    } finally {
      await unmount();
    }
  });

  test("a failed filtered read keeps every option and can switch to another repository", async () => {
    const { container, fetches, win, resolve, unmount } = await mountTabWithGatedFetch("", "workspace");
    const payload = { pull_requests: [ROW_OPEN], repos: ["acme/api", "acme/web"] };
    const repoReads = (encoded: string) => fetches.filter((url) => url.includes(`repo=${encoded}`));
    const openOptions = async (): Promise<Element[]> => {
      await press(win, container.querySelector('[role="combobox"]'));
      return [...win.document.querySelectorAll('[role="option"]')] as unknown as Element[];
    };
    try {
      await act(async () => resolve("/pull-requests", jsonResponse(payload)));
      await act(async () => {});
      const options = await openOptions();
      await press(
        win,
        options.find((option) => option.textContent === "acme/api") as unknown as Element,
      );
      expect(repoReads("acme%2Fapi")).toHaveLength(1);
      await act(async () => resolve("repo=acme%2Fapi", new Response("boom", { status: 500 })));
      await act(async () => {});
      expect(container.querySelector('[role="alert"]')).not.toBeNull();

      // The failed read must not take the scope's vocabulary with it.
      const afterFailure = await openOptions();
      expect(afterFailure.map((option) => option.textContent)).toEqual([
        t("en", "pullRequests.filterRepoAll"),
        "acme/api",
        "acme/web",
      ]);
      await press(
        win,
        afterFailure.find((option) => option.textContent === "acme/web") as unknown as Element,
      );
      expect(repoReads("acme%2Fweb")).toHaveLength(1);
      await act(async () =>
        resolve("repo=acme%2Fweb", jsonResponse({ pull_requests: [ROW_CLOSED], repos: ["acme/api", "acme/web"] })),
      );
      await act(async () => {});
      expect(container.textContent ?? "").toContain("Revert the cache change");
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await unmount();
    }
  });

  test("target scope hides the repository dropdown and never sends repo= across target switches", async () => {
    const { container, fetches, switchTarget, resolve, unmount } = await mountTabWithGatedFetch("");
    const payload = { pull_requests: [ROW_OPEN], repos: ["acme/api", "acme/web"] };
    try {
      await act(async () => resolve("/pull-requests", jsonResponse(payload)));
      await act(async () => {});
      expect(container.textContent ?? "").toContain("Add the export button");
      expect(container.querySelector('[role="combobox"]')).toBeNull();

      await switchTarget("2");
      const targetTwoReads = fetches.filter((url) => url.includes("/targets/2/"));
      expect(targetTwoReads).toHaveLength(1);
      expect(targetTwoReads[0]).not.toContain("repo=");
      expect(fetches.every((url) => !url.includes("repo="))).toBe(true);
      await act(async () => resolve("/targets/2/pull-requests", jsonResponse(payload)));
      await act(async () => {});
      expect(container.querySelector('[role="combobox"]')).toBeNull();
    } finally {
      await unmount();
    }
  });

  test("a workspace-scope repository filter resets when the scope switches to a target", async () => {
    const fetches: string[] = [];
    const payload = { pull_requests: [ROW_OPEN], repos: ["acme/api", "acme/web"] };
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
    const { container, win, unmount } = await mountView(createElement(Harness), {
      fetch: (async (input: unknown) => {
        const url = String(input);
        fetches.push(url);
        if (url.includes("repo=acme%2Fapi")) {
          return jsonResponse({ pull_requests: [ROW_CLOSED], repos: ["acme/api", "acme/web"] });
        }
        return jsonResponse(payload);
      }) as unknown as typeof fetch,
    });
    try {
      await act(async () => {});
      expect(container.querySelector('[role="combobox"]')).not.toBeNull();
      await press(win, container.querySelector('[role="combobox"]'));
      const option = [...win.document.querySelectorAll('[role="option"]')].find(
        (row) => row.textContent === "acme/api",
      );
      await press(win, option as unknown as Element);
      await act(async () => {});
      expect(fetches.some((url) => url.includes("repo=acme%2Fapi"))).toBe(true);
      expect(container.textContent ?? "").toContain("Revert the cache change");

      await act(async () => setScope({ kind: "target", targetId: "2" }));
      await act(async () => {});
      const targetReads = fetches.filter((url) => url.includes("/targets/2/pull-requests"));
      expect(targetReads).toHaveLength(1);
      expect(targetReads[0]).not.toContain("repo=");
      expect(container.querySelector('[role="combobox"]')).toBeNull();
      expect(container.textContent ?? "").toContain("Add the export button");
    } finally {
      await unmount();
    }
  });

  test("the refresh button re-reads the list and is disabled while the read is in flight", async () => {
    const { container, fetches, win, resolve, unmount } = await mountTabWithGatedFetch("");
    const listReads = () => fetches.filter((url) => url.endsWith("/pull-requests"));
    const refreshButton = () =>
      [...container.querySelectorAll("button")].find(
        (button) => button.getAttribute("aria-label") === t("en", "pullRequests.refreshAria"),
      ) as HTMLButtonElement | undefined;
    try {
      await act(async () => resolve("/pull-requests", jsonResponse({ pull_requests: [ROW_OPEN] })));
      await act(async () => {});
      expect(listReads()).toHaveLength(1);
      expect(refreshButton()?.disabled).toBe(false);

      await press(win, refreshButton());
      expect(listReads()).toHaveLength(2);
      expect(refreshButton()?.disabled).toBe(true);

      await act(async () => resolve("/pull-requests", jsonResponse({ pull_requests: [ROW_CLOSED] })));
      await act(async () => {});
      expect(refreshButton()?.disabled).toBe(false);
      expect(container.textContent ?? "").toContain("Revert the cache change");
    } finally {
      await unmount();
    }
  });

  test("a list read that fails after closing the detail shows the error face, and retry re-reads", async () => {
    const { container, fetches, text, win, rerender, resolve, unmount } = await mountTabWithGatedFetch("");
    const listReads = () => fetches.filter((url) => url.endsWith("/pull-requests"));
    try {
      await act(async () => resolve("/pull-requests", jsonResponse({ pull_requests: [ROW_OPEN] })));
      await act(async () => {});
      expect(text()).toContain("Add the export button");

      await rerender("acme/web/133");
      await act(async () => resolve("/pull-requests/acme/web/133", jsonResponse(DETAIL)));
      await act(async () => {});
      expect(text()).toContain("Fix the login flow");
      await press(
        win,
        [...container.querySelectorAll("button")].find(
          (button) => button.textContent === t("en", "pullRequests.backToList"),
        ),
      );
      // The list is warm: Back paints it without a read.
      expect(listReads()).toHaveLength(1);
      expect(text()).toContain("Add the export button");

      // An explicit refresh forces the read, and this one fails.
      const refresh = [...container.querySelectorAll("button")].find(
        (button) => button.getAttribute("aria-label") === t("en", "pullRequests.refreshAria"),
      );
      await press(win, refresh);
      expect(listReads()).toHaveLength(2);
      await act(async () => resolve("/pull-requests", new Response("boom", { status: 500 })));
      await act(async () => {});
      // The warm list stays mounted; the failure is announced, not swapped in.
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(text()).toContain(t("en", "common.loadFailed"));
      expect(text()).toContain("Add the export button");

      await press(win, refresh);
      expect(listReads()).toHaveLength(3);
      await act(async () => resolve("/pull-requests", jsonResponse({ pull_requests: [ROW_CLOSED] })));
      await act(async () => {});
      expect(text()).toContain("Revert the cache change");
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await unmount();
    }
  });
});
