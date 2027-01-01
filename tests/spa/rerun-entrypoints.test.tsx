import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import { en } from "../../src/i18n/en";
import { zhCN } from "../../src/i18n/zh-CN";
import { enAdmin } from "../../src/i18n/admin/en";
import { zhCNAdmin } from "../../src/i18n/admin/zh-CN";
import type { SpaBoot } from "../../src/spa/boot";
import { PullRequestDetail } from "../../src/spa/pages/PullRequestDetail";
import type { ReadScope } from "../../src/spa/pages/data";
import { WorkspaceRerunBadgeRow } from "../../src/spa/pages/WorkspaceRerunBadgeRow";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";
import { RuntimePage } from "../../src/spa/admin/RuntimePage";
import { installDom } from "./dom";

const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const REPO_PATH = "/dashboard/ws_acme/repos/tgt_1";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

type Call = { url: string; method: string; body: string };

function detailBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pull_request: {
      number: 42,
      owner: "acme",
      repo: "api",
      title: "Handle retries",
      state: "open",
      head_sha: HEAD_SHA,
      first_seen_at: "2026-12-20 10:00:00",
      last_seen_at: "2026-12-21 10:00:00",
      reviewing: { state: "none" },
    },
    counts: { findings: 0, reviews: 1, failures: 0, must_fix: 0 },
    latest_review: null,
    ...over,
  };
}

const mountedClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (mountedClosers.length > 0) {
    const close = mountedClosers.pop();
    if (close) await close();
  }
});

async function mountNode(
  url: string,
  render: (win: Window) => ReactElement,
  fetchImpl: (input: unknown, init?: RequestInit) => Promise<Response>,
  boot?: Partial<SpaBoot>,
): Promise<{ win: Window; container: HTMLElement; close: () => Promise<void> }> {
  const { win, cleanup } = installDom(url);
  (win as unknown as { __BOOT__?: Partial<SpaBoot> }).__BOOT__ = {
    locale: "en",
    login: "dana",
    name: "Dana",
    workspaceRef: "ws_acme",
    deploymentMode: "self-hosted",
    ...boot,
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    fetchImpl(input, init)) as typeof globalThis.fetch;
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  const root: Root = createRoot(host as unknown as Element);
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await act(async () => root.unmount());
    globalThis.fetch = realFetch;
    cleanup();
  };
  mountedClosers.push(close);
  await act(async () => root.render(render(win)));
  for (let i = 0; i < 5; i += 1) await act(async () => {});
  return { win, container: host as unknown as HTMLElement, close };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await act(async () => {});
}

async function clickRerunAndConfirm(container: HTMLElement, win: Window): Promise<void> {
  await click(win, findButton(container, "Rerun review"));
  await click(win, findButton(container, "Confirm Rerun"));
}

async function click(win: Window, node: Element | null | undefined): Promise<void> {
  if (node == null) throw new Error("click target is null");
  await act(async () => {
    node.dispatchEvent(
      new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event,
    );
  });
  await flush();
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === label,
  );
  if (button === undefined) throw new Error(`button not found: ${label}`);
  return button as unknown as HTMLButtonElement;
}

function typeInput(win: Window, input: Element | null, value: string): Promise<void> {
  return act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
    setValue?.call(input, value);
    input?.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
  });
}

function submitForm(win: Window, node: Element | null): Promise<void> {
  const form = node?.closest("form") ?? node;
  return act(async () => {
    form?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
  });
}

function makeDetailFetch(options?: {
  onRerun?: (url: string) => Response | Promise<Response>;
  detailStatus?: number;
  detailPayload?: unknown;
  scope?: ReadScope;
}): { fetch: (input: unknown, init?: RequestInit) => Promise<Response>; calls: Call[] } {
  const calls: Call[] = [];
  const fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    calls.push({ url: url.pathname + url.search, method, body: String(init?.body ?? "") });
    if (method === "POST" && url.pathname.endsWith("/rerun")) {
      if (options?.onRerun) return options.onRerun(url.pathname);
      return json({ status: "starting", rerun_request_id: "req-1", head_sha: HEAD_SHA }, 202);
    }
    if (method === "GET" && /\/pull-requests\/[^/]+\/[^/]+\/\d+$/.test(url.pathname)) {
      return options?.detailPayload !== undefined
        ? json(options.detailPayload, options.detailStatus ?? 200)
        : json(detailBody(), options?.detailStatus ?? 200);
    }
    if (method === "GET" && /\/(findings|reviews|failures)$/.test(url.pathname)) {
      return json({ items: [], total: 0 });
    }
    return json({}, 200);
  }) as (input: unknown, init?: RequestInit) => Promise<Response>;
  return { fetch, calls };
}

function renderDetail(
  scope: ReadScope = { kind: "target", targetId: "tgt_1" },
  over: { canManage?: boolean; locale?: "en" | "zh_CN" } = {},
) {
  return () =>
    createElement(PullRequestDetail, {
      locale: over.locale ?? "en",
      scope,
      prKey: "acme/api/42",
      prRef: { owner: "acme", repo: "api", number: 42 },
      onBack: () => {},
      canManage: over.canManage ?? true,
    });
}

const PR_URL = `http://localhost${REPO_PATH}?tab=pull-requests&pr=acme%2Fapi%2F42`;

describe("PR detail rerun action and ?rerun=1 confirmation", () => {
  test("renders compact Rerun action, moves billing disclosure into confirm prompt and posts nothing before Confirm", async () => {
    const stub = makeDetailFetch();
    const page = await mountNode(PR_URL, renderDetail(), stub.fetch);
    try {
      expect(page.container.textContent).toContain("Rerun review");
      expect(page.container.textContent).not.toContain("new review round");
      expect(page.container.querySelector('[data-slot="rerun-confirm-inline"]')).toBeNull();
      expect(stub.calls.filter((call) => call.method === "POST")).toHaveLength(0);

      await click(page.win, findButton(page.container, "Rerun review"));
      expect(page.container.querySelector('[data-slot="rerun-confirm-inline"]')).not.toBeNull();
      expect(page.container.textContent).toContain("consumes workspace review quota");
      expect(page.container.textContent).toContain("no new model charge");
      expect(stub.calls.filter((call) => call.method === "POST")).toHaveLength(0);

      await click(page.win, findButton(page.container, "Confirm Rerun"));
      expect(stub.calls.filter((call) => call.method === "POST")).toHaveLength(1);
    } finally {
      await page.close();
    }
  });

  test("ZH locale renders the Rerun action and moves billing disclosure into confirm prompt", async () => {
    const stub = makeDetailFetch();
    const page = await mountNode(
      PR_URL,
      renderDetail({ kind: "target", targetId: "tgt_1" }, { locale: "zh_CN" }),
      stub.fetch,
      { locale: "zh_CN" },
    );
    try {
      expect(page.container.textContent).toContain(zhCN.pullRequests.rerunAction);
      expect(page.container.textContent).not.toContain(zhCN.pullRequests.rerunBillingDisclosure);
      await click(page.win, findButton(page.container, zhCN.pullRequests.rerunAction));
      expect(page.container.textContent).toContain(zhCN.pullRequests.rerunBillingDisclosure);
    } finally {
      await page.close();
    }
  });

  test("?rerun=1 shows head SHA + disclosure, issues ZERO POST on render, Confirm issues one POST and starting clears rerun and refreshes", async () => {
    const stub = makeDetailFetch();
    const page = await mountNode(`${PR_URL}&rerun=1`, renderDetail(), stub.fetch);
    try {
      const banner = page.container.querySelector('[data-slot="rerun-confirmation-banner"]');
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain(HEAD_SHA);
      expect(banner?.textContent).toContain(en.pullRequests.rerunBillingDisclosure);
      expect(stub.calls.filter((call) => call.method === "POST")).toHaveLength(0);
      const headReadsBefore = stub.calls.filter(
        (call) => call.method === "GET" && call.url.endsWith("/pull-requests/acme/api/42"),
      ).length;

      await click(page.win, findButton(page.container, "Confirm Rerun"));

      const posts = stub.calls.filter((call) => call.method === "POST");
      expect(posts).toHaveLength(1);
      expect(posts[0]!.url).toBe("/dashboard/ws_acme/api/targets/tgt_1/pull-requests/acme/api/42/rerun");
      expect(page.container.textContent).toContain("Starting the rerun.");
      expect(new URL(page.win.location.href).searchParams.get("rerun")).toBeNull();
      expect(new URL(page.win.location.href).searchParams.get("pr")).toBe("acme/api/42");
      expect(page.win.location.pathname).toBe(REPO_PATH);
      expect(page.container.querySelector('[data-slot="rerun-confirmation-banner"]')).toBeNull();
      const headReadsAfter = stub.calls.filter(
        (call) => call.method === "GET" && call.url.endsWith("/pull-requests/acme/api/42"),
      ).length;
      expect(headReadsAfter).toBeGreaterThan(headReadsBefore);
    } finally {
      await page.close();
    }
  });

  test("workspace scope Confirm POSTs the workspace rerun route", async () => {
    const stub = makeDetailFetch();
    const page = await mountNode(
      PR_URL,
      renderDetail({ kind: "workspace" }),
      stub.fetch,
    );
    try {
      await clickRerunAndConfirm(page.container, page.win);
      const posts = stub.calls.filter((call) => call.method === "POST");
      expect(posts).toHaveLength(1);
      expect(posts[0]!.url).toBe("/dashboard/ws_acme/api/pull-requests/acme/api/42/rerun");
    } finally {
      await page.close();
    }
  });

  test("403 refusal copy uses can_use_comment_trigger for both comment-route cases and never leaks raw error", async () => {
    for (const canUseComment of [true, false]) {
      const stub = makeDetailFetch({
        onRerun: () =>
          json({ error: "forbidden", can_use_comment_trigger: canUseComment }, 403),
      });
      const page = await mountNode(PR_URL, renderDetail(), stub.fetch);
      try {
        await clickRerunAndConfirm(page.container, page.win);
        const expected = canUseComment
          ? "You don’t have permission to rerun this review here. To rerun on GitHub, mention the bot in a PR comment."
          : "You don’t have permission to rerun this review.";
        expect(page.container.textContent).toContain(expected);
        expect(page.container.textContent).not.toContain("forbidden");
      } finally {
        await page.close();
      }
    }
  });

  test("non-manager ?rerun=1 renders immediate refusal banner with zero POST and no Confirm button, resolving server can_use_comment_trigger", async () => {
    for (const canUseComment of [true, false]) {
      const stub = makeDetailFetch({
        detailStatus: 403,
        detailPayload: { error: "forbidden", can_use_comment_trigger: canUseComment },
      });
      const page = await mountNode(`${PR_URL}&rerun=1`, renderDetail(undefined, { canManage: false }), stub.fetch, {
        login: "someone-else",
      });
      try {
        const banner = page.container.querySelector('[data-slot="rerun-refusal-banner"]');
        expect(banner).not.toBeNull();
        const expected = canUseComment
          ? "You don’t have permission to rerun this review here. To rerun on GitHub, mention the bot in a PR comment."
          : "You don’t have permission to rerun this review.";
        expect(banner?.textContent).toContain(expected);
        expect(
          [...page.container.querySelectorAll("button")].some(
            (button) => button.textContent?.trim() === "Confirm Rerun",
          ),
        ).toBe(false);
        expect(stub.calls.filter((call) => call.method === "POST")).toHaveLength(0);
      } finally {
        await page.close();
      }
    }
  });

  test("409 already_running and 409 refused show localized copy without raw reason", async () => {
    const already = makeDetailFetch({
      onRerun: () => json({ status: "already_running" }, 409),
    });
    const page1 = await mountNode(PR_URL, renderDetail(), already.fetch);
    try {
      await clickRerunAndConfirm(page1.container, page1.win);
      expect(page1.container.textContent).toContain("A review is already running for this commit.");
    } finally {
      await page1.close();
    }

    const refused = makeDetailFetch({
      onRerun: () => json({ status: "refused", reason: "operational_paused" }, 409),
    });
    const page2 = await mountNode(PR_URL, renderDetail(), refused.fetch);
    try {
      await clickRerunAndConfirm(page2.container, page2.win);
      expect(page2.container.textContent).toContain(en.pullRequests.rerunFailed);
      expect(page2.container.textContent).not.toContain("operational_paused");
    } finally {
      await page2.close();
    }
  });
});

describe("WorkspaceRerunBadgeRow", () => {
  test("reads initial setting, toggles and PUTs suppressPublicRepoBadge", async () => {
    let stored = false;
    const calls: Call[] = [];
    const fetchImpl = async (input: unknown, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? "GET";
      const body = String(init?.body ?? "");
      calls.push({ url: String(input), method, body });
      if (method === "PUT") {
        const parsed = JSON.parse(body) as { suppressPublicRepoBadge: boolean };
        stored = parsed.suppressPublicRepoBadge;
        return json({ suppressPublicRepoBadge: stored });
      }
      return json({ suppressPublicRepoBadge: stored });
    };
    const page = await mountNode(
      "http://localhost/dashboard/ws_acme/settings?tab=configuration",
      () =>
        createElement(WorkspaceRerunBadgeRow, {
          locale: "en",
          workspaceRef: "ws_acme",
        }),
      fetchImpl,
    );
    try {
      const row = page.container.querySelector('[data-setting="workspace-rerun-badge"]');
      expect(row).not.toBeNull();
      expect(row?.textContent).toContain(en.workspace.rerunBadgeHeading);
      await click(page.win, findButton(row as HTMLElement, t("en", "settingsRow.edit")));
      const checkbox = row?.querySelector('input[type="checkbox"]') as unknown as HTMLInputElement;
      expect(checkbox.checked).toBe(false);

      await act(async () => checkbox.click());
      expect(checkbox.checked).toBe(true);
      expect(calls.filter((call) => call.method === "PUT")).toHaveLength(0);

      await click(page.win, findButton(page.container, t("en", "common.save")));
      const puts = calls.filter((call) => call.method === "PUT");
      expect(puts).toHaveLength(1);
      expect(JSON.parse(puts[0]!.body)).toEqual({ suppressPublicRepoBadge: true });
      expect(row?.textContent).toContain(en.workspace.rerunBadgeSaved);
      expect(row?.textContent).toContain(en.workspace.rerunBadgeStateDisabled);
    } finally {
      await page.close();
    }
  });

  test("is mounted in WorkspaceSettingsPage ?tab=review-policy and loads its value", async () => {
    const fetchImpl = async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/api/settings/rerun-badge")) return json({ suppressPublicRepoBadge: true });
      if (url.endsWith("/api/settings/bot-pr-policy")) return json({ mode: "ignore", allowlist: [] });
      return json({ month: "2026-12", sharedReviews: 0, ownReviews: 0, sharedBot: "not-in-plan", plan: { id: "free", name: "Free" }, usageBreakdown: { sharedCreditsMicros: 0, ownCreditsMicros: 0 }, grants: [] });
    };
    const page = await mountNode(
      "http://localhost/dashboard/ws_acme/settings?tab=review-policy",
      () =>
        createElement(WorkspaceSettingsPage, {
          boot: {
            locale: "en",
            login: "dana",
            name: "Dana",
            workspaceRef: "ws_acme",
            deploymentMode: "self-hosted",
            memberships: [
              { id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" },
            ],
          },
        }),
      fetchImpl,
    );
    try {
      const row = page.container.querySelector(
        '[data-slot="workspace-review-policy"] [data-setting="workspace-rerun-badge"]',
      );
      expect(row).not.toBeNull();
      await click(page.win, findButton(row as HTMLElement, t("en", "settingsRow.edit")));
      const checkbox = row?.querySelector('input[type="checkbox"]') as unknown as HTMLInputElement;
      expect(checkbox.checked).toBe(true);
    } finally {
      await page.close();
    }
  });
});

describe("Admin RuntimePage publicOrigin control", () => {
  const DURATION_REPORT = {
    window: { days: 30, startMs: 0, endMs: 1 },
    sampleSize: 0,
    total: null,
    phases: { queueWait: null, execution: null, publication: null },
    excluded: { "check-open-at-settle": 0, "no-settlement-record": 0, "no-boundary": 0, unsettled: 0, "pre-prepare": 0 },
    cutoff: null,
  };

  async function mountRuntime() {
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if ((init?.method ?? "GET") === "PATCH") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        patches.push(body);
        return json({
          publicOrigin: {
            value: body.publicOrigin ?? null,
            default: "https://inspector.mstar.page",
          },
        });
      }
      if (url.includes("/duration-report")) return json(DURATION_REPORT);
      return json({
        concurrency: 24,
        min: 1,
        max: 256,
        degraded: false,
        publicOrigin: { value: "https://inspector.mstar.page", default: "https://inspector.mstar.page" },
      });
    };
    const page = await mountNode(
      "http://localhost/_internal_admin/runtime",
      () => createElement(RuntimePage, { locale: "en" }),
      fetchImpl,
    );
    return { ...page, patches };
  }

  test("saves a valid https origin via PATCH /api/runtime and shows effective default", async () => {
    const page = await mountRuntime();
    try {
      const input = page.container.querySelector("#public-origin");
      expect(input).not.toBeNull();
      expect(page.container.querySelector("[data-public-origin='current']")?.textContent).toContain(
        "https://inspector.mstar.page",
      );
      await typeInput(page.win, input, "https://review.example.com");
      await flush();
      await submitForm(page.win, input);
      await flush();
      expect(page.patches).toEqual([{ publicOrigin: "https://review.example.com" }]);
      expect(page.container.querySelector("[data-public-origin='current']")?.textContent).toContain(
        "https://review.example.com",
      );
    } finally {
      await page.close();
    }
  });

  test("rejects trailing slash locally with zero PATCH and empty input PATCHes null to disable", async () => {
    const page = await mountRuntime();
    try {
      const input = page.container.querySelector("#public-origin");
      await typeInput(page.win, input, "https://review.example.com/");
      await flush();
      await submitForm(page.win, input);
      await flush();
      expect(page.patches).toHaveLength(0);

      await typeInput(page.win, input, "");
      await flush();
      await submitForm(page.win, input);
      await flush();
      expect(page.patches).toEqual([{ publicOrigin: null }]);
    } finally {
      await page.close();
    }
  });
});

describe("rerun entrypoints i18n parity and exact approved copy", () => {
  test("EN strings match the approved copy verbatim and ZH has identical leaf keys", () => {
    expect(en.pullRequests.rerunRefusedComment).toBe(
      "You don’t have permission to rerun this review here. To rerun on GitHub, mention the bot in a PR comment.",
    );
    expect(en.pullRequests.rerunRefused).toBe("You don’t have permission to rerun this review.");
    expect(en.pullRequests.rerunAlreadyRunning).toBe("A review is already running for this commit.");
    expect(en.pullRequests.rerunStarting).toBe("Starting the rerun.");
    expect(en.pullRequests.rerunConfirmButton).toBe("Confirm Rerun");
    expect(en.pullRequests.rerunAction).toBe("Rerun review");

    const prKeys = (obj: object) =>
      Object.keys(obj)
        .filter((key) => key.startsWith("rerun"))
        .sort();
    expect(prKeys(zhCN.pullRequests)).toEqual(prKeys(en.pullRequests));
    expect(prKeys(zhCN.workspace)).toEqual(prKeys(en.workspace));
    expect(prKeys(zhCNAdmin.admin.runtime)).toEqual(prKeys(enAdmin.admin.runtime));
    for (const key of prKeys(zhCN.pullRequests) as Array<keyof typeof zhCN.pullRequests>) {
      expect(String(zhCN.pullRequests[key]).length).toBeGreaterThan(0);
    }
  });
});
