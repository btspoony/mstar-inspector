import { describe, expect, test } from "bun:test";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import {
  scopedFeedbackCandidatesUrl,
  scopedFeedbackPromoteUrl,
  type AppDetailSearch,
  type FeedbackCandidates,
} from "../../src/spa/pages/data";
import { AppInsightsTab } from "../../src/spa/pages/AppInsightsTab";
import { FeedbackPromotionCandidatesCard } from "../../src/spa/pages/FeedbackPromotionCandidatesCard";
import type { QualityMetrics } from "../../src/spa/pages/insights-quality-data";
import { installDom } from "./dom";
import { press } from "./pull-request-fixtures";

const CANDIDATES: FeedbackCandidates = {
  path_ignore: [
    {
      kind: "path_ignore",
      key: "pi-client",
      filePath: "src/generated/client.ts",
      count: 3,
      feedbackIds: ["fb-p1", "fb-p2", "fb-p3"],
      signals: ["false_positive", "noisy_style"],
    },
  ],
  custom_rule: [
    {
      kind: "custom_rule",
      key: "cr-correctness",
      category: "correctness",
      mergeClass: "must-fix",
      count: 4,
      feedbackIds: ["fb-c1", "fb-c2", "fb-c3", "fb-c4"],
      sampleNotes: ["Style preference only", "Triggered on a mock"],
      draftRuleText: "Flag correctness issues only when a failing case is shown.",
    },
  ],
};

const METRICS: QualityMetrics = {
  total_findings: 10,
  addressed_count: 6,
  dismissed_count: 2,
  open_count: 2,
  addressed_rate: 0.6,
  dismissal_rate: 0.2,
  by_merge_class: {
    "must-fix": { total: 4, addressed: 3, dismissed: 0, open: 1 },
    "should-fix": { total: 3, addressed: 2, dismissed: 1, open: 0 },
    "may-fix": { total: 2, addressed: 1, dismissed: 1, open: 0 },
    nit: { total: 1, addressed: 0, dismissed: 0, open: 1 },
  },
  verified_fix_count: 5,
  non_fix_dismissal_count: 2,
  unverifiable_count: 3,
  unverifiable_by_reason: { b_reason: 2, a_reason: 2, c_reason: 5 },
  top_categories: [{ category: "correctness", count: 4 }],
  hotspot_files: [{ file_path: "src/a.ts", total: 5, addressed: 3, open: 2 }],
  total_credit_micros: 15_000_000,
  cost_per_addressed_finding_micros: 2_500_000,
  by_bot: [],
};

const SUMMARY = {
  window_days: 30,
  reviews_total: 8,
  findings_by_severity: [{ severity: "must-fix", count: 4 }],
  verdict_distribution: [{ verdict: "approve", count: 4 }],
  weekly_trend: [],
  daily_trend: [],
  findings_distribution: [],
  repos: [],
  quality_metrics: METRICS,
};

const TOKEN_USAGE = {
  window_days: 30,
  buckets: [],
  total: { requests: 0, input: 0, cache_read: 0, cache_write: 0, output: 0, total: 0, cost_usd: 0 },
  attempts: 0,
  trend: { granularity: "day", buckets: [] },
};

const SEARCH: AppDetailSearch = { tab: "settings", window: "30", repo: "", pr: "", section: "quality" };

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type FetchCall = { url: string; method: string; body?: Record<string, unknown> };

function recordingFetch(
  calls: FetchCall[],
  respond: (url: string, init?: RequestInit) => Response | Promise<Response>,
): typeof globalThis.fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ url, method: init?.method ?? "GET", body });
    return respond(url, init);
  }) as typeof globalThis.fetch;
}

async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i += 1) await act(async () => {});
}

async function mountNode(
  element: ReactElement,
  options: { fetchImpl?: typeof globalThis.fetch; url?: string; boot?: SpaBoot } = {},
) {
  const { win, cleanup } = installDom(options.url ?? "http://localhost/dashboard/ws_one/apps/1");
  if (options.boot !== undefined) {
    const bootWindow = win as unknown as { __BOOT__?: SpaBoot };
    bootWindow.__BOOT__ = options.boot;
  }
  const realFetch = globalThis.fetch;
  if (options.fetchImpl !== undefined) globalThis.fetch = options.fetchImpl;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  try {
    await act(async () => root.render(element));
    await flush();
  } catch (error) {
    globalThis.fetch = realFetch;
    cleanup();
    throw error;
  }
  return {
    container: container as unknown as HTMLElement,
    win,
    rerender: async (next: ReactElement) => {
      await act(async () => root.render(next));
      await flush();
    },
    close: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

function dispatchPointer(win: Window, target: Element | null | undefined, type: string): void {
  target?.dispatchEvent(
    new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }) as unknown as Event,
  );
}

function dispatchMouse(win: Window, target: Element | null | undefined, type: string): void {
  target?.dispatchEvent(
    new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }) as unknown as Event,
  );
}

async function chooseSelect(win: Window, trigger: Element | null | undefined, optionText: string): Promise<void> {
  expect(trigger).toBeDefined();
  await act(async () => {
    dispatchPointer(win, trigger, "pointerdown");
    dispatchMouse(win, trigger, "click");
  });
  const doc = win.document as unknown as Document;
  const option = [...doc.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (node) => node.textContent?.trim() === optionText,
  );
  expect(option).toBeDefined();
  await act(async () => {
    dispatchPointer(win, option, "pointerup");
    dispatchMouse(win, option, "click");
  });
  await flush(2);
}

function typeInto(win: Window, element: Element | null | undefined, value: string): void {
  expect(element).toBeDefined();
  const proto = element?.tagName === "TEXTAREA" ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
  element?.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
}

function candidateItem(root: ParentNode, kind: "custom_rule" | "path_ignore"): Element {
  const item = root.querySelector(`[data-slot="feedback-promotion-candidate"][data-kind="${kind}"]`);
  expect(item).not.toBeNull();
  return item as Element;
}

describe("FeedbackPromotionCandidatesCard", () => {
  test("fetches the target and workspace candidate URLs and reloads on scope change", async () => {
    const calls: FetchCall[] = [];
    const targetScope = { kind: "target", targetId: "t-1" } as const;
    const workspaceScope = { kind: "workspace" } as const;
    const view = await mountNode(
      createElement(FeedbackPromotionCandidatesCard, { locale: "en", scope: targetScope, canManage: true }),
      {
        fetchImpl: recordingFetch(calls, (url) =>
          json(url.includes("/api/targets/") ? CANDIDATES : { path_ignore: [], custom_rule: [] }),
        ),
      },
    );
    try {
      const candidateCalls = () => calls.filter((call) => call.url.includes("/feedback/candidates"));
      expect(candidateCalls().map((call) => call.url)).toEqual([
        scopedFeedbackCandidatesUrl("/dashboard/ws_one", targetScope),
      ]);
      expect(view.container.textContent).toContain("correctness");

      await view.rerender(
        createElement(FeedbackPromotionCandidatesCard, { locale: "en", scope: workspaceScope, canManage: true }),
      );
      expect(candidateCalls().map((call) => call.url)).toEqual([
        scopedFeedbackCandidatesUrl("/dashboard/ws_one", targetScope),
        scopedFeedbackCandidatesUrl("/dashboard/ws_one", workspaceScope),
      ]);
      expect(view.container.querySelector('[data-slot="feedback-promotion-empty"]')).not.toBeNull();
    } finally {
      await view.close();
    }
  });

  test("degrades locally on network, non-OK and unparseable candidate responses", async () => {
    const failures: Array<(url: string) => Promise<Response>> = [
      async () => {
        throw new Error("offline");
      },
      async () => json({ error: "forbidden" }, 403),
      async () => json({ custom_rule: "broken" }),
    ];
    for (const respond of failures) {
      const view = await mountNode(
        createElement(FeedbackPromotionCandidatesCard, { locale: "en", scope: { kind: "workspace" } }),
        { fetchImpl: recordingFetch([], respond) },
      );
      try {
        const hint = view.container.querySelector('[data-slot="feedback-promotion-load-error"]');
        expect(hint?.textContent).toContain(t("en", "insights.quality.promotionCandidatesLoadFailed"));
        expect(view.container.querySelectorAll('[data-slot="feedback-promotion-candidate"]')).toHaveLength(0);
        expect(view.container.querySelector('[role="alert"]')).toBeNull();
      } finally {
        await view.close();
      }
    }
  });

  test("renders both candidate kinds with count, merge class, notes and drafts, and the empty state", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const view = await mountNode(
        createElement(FeedbackPromotionCandidatesCard, {
          locale,
          scope: { kind: "target", targetId: "t-1" },
          canManage: true,
        }),
        { fetchImpl: recordingFetch([], async () => json(CANDIDATES)) },
      );
      try {
        const custom = candidateItem(view.container, "custom_rule");
        const pathIgnore = candidateItem(view.container, "path_ignore");
        expect(custom.textContent).toContain("correctness");
        expect(custom.textContent).toContain("must-fix");
        expect(custom.textContent).toContain(t(locale, "insights.quality.promotionCount", { count: 4 }));
        for (const note of CANDIDATES.custom_rule[0]?.sampleNotes ?? []) expect(custom.textContent).toContain(note);
        expect(custom.querySelector<HTMLTextAreaElement>('[data-slot="feedback-promotion-draft"]')?.value).toBe(
          CANDIDATES.custom_rule[0]?.draftRuleText,
        );
        expect(pathIgnore.textContent).toContain("src/generated/client.ts");
        expect(pathIgnore.textContent).toContain(t(locale, "insights.quality.promotionCount", { count: 3 }));
        expect(pathIgnore.querySelector<HTMLInputElement>('[data-slot="feedback-promotion-draft"]')?.value).toBe(
          "src/generated/client.ts",
        );
        expect(view.container.textContent).toContain(t(locale, "insights.quality.promotionCandidatesHeading"));
        expect(view.container.textContent).not.toMatch(/\bRP\b/);
      } finally {
        await view.close();
      }
    }

    const empty = await mountNode(
      createElement(FeedbackPromotionCandidatesCard, {
        locale: "zh_CN",
        scope: { kind: "workspace" },
      }),
      { fetchImpl: recordingFetch([], async () => json({ custom_rule: [], path_ignore: [] })) },
    );
    try {
      expect(empty.container.querySelector('[data-slot="feedback-promotion-empty"]')?.textContent).toBe(
        t("zh_CN", "insights.quality.promotionCandidatesEmpty"),
      );
      expect(empty.container.textContent).toContain("误报沉淀候选");
      expect(empty.container.textContent).not.toContain("Promotion candidates");
    } finally {
      await empty.close();
    }
  });

  test("edits custom rule draft and target scope, posts the whole feedback group and removes on success", async () => {
    const calls: FetchCall[] = [];
    const view = await mountNode(
      createElement(FeedbackPromotionCandidatesCard, {
        locale: "en",
        scope: { kind: "target", targetId: "t-1" },
        canManage: true,
      }),
      {
        fetchImpl: recordingFetch(calls, (url, init) => {
          if (init?.method === "POST") {
            return json({ value: "Only reproducible defects.", feedback_updated: 4, rules: {} });
          }
          return json(CANDIDATES);
        }),
      },
    );
    try {
      const custom = candidateItem(view.container, "custom_rule");
      const edited = "Only report defects backed by a failing test.";
      await act(async () => typeInto(view.win, custom.querySelector("textarea"), edited));
      await chooseSelect(
        view.win,
        custom.querySelector('[role="combobox"]'),
        t("en", "insights.quality.promotionScopeTarget"),
      );
      await press(view.win, custom.querySelector('[data-slot="feedback-promotion-submit"]'));
      await flush();

      const posts = calls.filter((call) => call.method === "POST");
      expect(posts).toHaveLength(1);
      expect(posts[0]?.url).toBe(scopedFeedbackPromoteUrl("/dashboard/ws_one"));
      expect(posts[0]?.body).toEqual({
        scope: "target",
        target_id: "t-1",
        kind: "custom_rule",
        value: edited,
        feedback_ids: ["fb-c1", "fb-c2", "fb-c3", "fb-c4"],
      });
      expect(view.container.querySelector('[data-kind="custom_rule"]')).toBeNull();
      expect(view.container.querySelector('[data-kind="path_ignore"]')).not.toBeNull();
      expect(view.container.textContent).toContain(
        t("en", "insights.quality.promotionSuccess", { count: 4 }),
      );
    } finally {
      await view.close();
    }
  });

  test("offers workspace-only scope on workspace pages and promotes edited path_ignore without target_id", async () => {
    const calls: FetchCall[] = [];
    const view = await mountNode(
      createElement(FeedbackPromotionCandidatesCard, {
        locale: "en",
        scope: { kind: "workspace" },
        canManage: true,
      }),
      {
        fetchImpl: recordingFetch(calls, (_url, init) =>
          init?.method === "POST"
            ? json({ value: "src/generated/", feedback_updated: 3, rules: {} })
            : json(CANDIDATES),
        ),
      },
    );
    try {
      const customTrigger = candidateItem(view.container, "custom_rule").querySelector('[role="combobox"]');
      await act(async () => {
        dispatchPointer(view.win, customTrigger, "pointerdown");
        dispatchMouse(view.win, customTrigger, "click");
      });
      const doc = view.win.document as unknown as Document;
      const optionTexts = [...doc.querySelectorAll('[role="option"]')].map(
        (node) => node.textContent?.trim() ?? "",
      );
      expect(optionTexts).toEqual([t("en", "insights.quality.promotionScopeWorkspace")]);
      const workspaceOption = [...doc.querySelectorAll<HTMLElement>('[role="option"]')][0];
      await act(async () => {
        dispatchPointer(view.win, workspaceOption, "pointerup");
        dispatchMouse(view.win, workspaceOption, "click");
      });
      await flush(2);

      const pathItem = candidateItem(view.container, "path_ignore");
      await act(async () => typeInto(view.win, pathItem.querySelector("input"), "src/generated/"));
      await press(view.win, pathItem.querySelector('[data-slot="feedback-promotion-submit"]'));
      await flush();

      const posts = calls.filter((call) => call.method === "POST");
      expect(posts[0]?.body).toEqual({
        scope: "workspace",
        kind: "path_ignore",
        value: "src/generated/",
        feedback_ids: ["fb-p1", "fb-p2", "fb-p3"],
      });
      expect(posts[0]?.body && "target_id" in posts[0].body).toBe(false);
    } finally {
      await view.close();
    }
  });

  test("disables blank or in-flight submissions and keeps the edited draft on promote failure", async () => {
    const pending = Promise.withResolvers<Response>();
    const calls: FetchCall[] = [];
    const view = await mountNode(
      createElement(FeedbackPromotionCandidatesCard, {
        locale: "en",
        scope: { kind: "target", targetId: "t-1" },
        canManage: true,
      }),
      {
        fetchImpl: recordingFetch(calls, (_url, init) => (init?.method === "POST" ? pending.promise : json(CANDIDATES))),
      },
    );
    try {
      const custom = candidateItem(view.container, "custom_rule");
      const textarea = custom.querySelector("textarea");
      const submit = () => custom.querySelector<HTMLButtonElement>('[data-slot="feedback-promotion-submit"]');

      await act(async () => typeInto(view.win, textarea, "   "));
      expect(submit()?.disabled).toBe(true);

      const edited = "Keep this draft after a failed promotion";
      await act(async () => typeInto(view.win, textarea, edited));
      expect(submit()?.disabled).toBe(false);

      await press(view.win, submit());
      expect(submit()?.disabled).toBe(true);
      expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);

      await act(async () => pending.resolve(json({ error: "invalid" }, 400)));
      await flush();

      expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(
        t("en", "insights.quality.promotionFailed"),
      );
      expect(custom.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe(edited);
      expect(view.container.querySelector('[data-kind="custom_rule"]')).not.toBeNull();
      expect(submit()?.disabled).toBe(false);
    } finally {
      await view.close();
    }
  });

  test("ignores in-flight promote outcome after scope change and unlocks the new scope", async () => {
    const workspaceCandidates: FeedbackCandidates = {
      ...CANDIDATES,
      custom_rule: [{ ...CANDIDATES.custom_rule[0]!, category: "workspace-rule" }],
    };
    const pending = Promise.withResolvers<Response>();
    const calls: FetchCall[] = [];
    const view = await mountNode(
      createElement(FeedbackPromotionCandidatesCard, {
        locale: "en",
        scope: { kind: "target", targetId: "t-1" },
        canManage: true,
      }),
      {
        fetchImpl: recordingFetch(calls, (url, init) => {
          if (init?.method === "POST") return pending.promise;
          return json(url.includes("/api/targets/") ? CANDIDATES : workspaceCandidates);
        }),
      },
    );
    try {
      const targetSubmit = candidateItem(view.container, "custom_rule").querySelector<HTMLButtonElement>(
        '[data-slot="feedback-promotion-submit"]',
      );
      await press(view.win, targetSubmit);
      expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
      expect(candidateItem(view.container, "custom_rule").querySelector<HTMLButtonElement>('[data-slot="feedback-promotion-submit"]')?.disabled).toBe(true);

      await view.rerender(
        createElement(FeedbackPromotionCandidatesCard, {
          locale: "en",
          scope: { kind: "workspace" },
          canManage: true,
        }),
      );

      const workspaceItem = candidateItem(view.container, "custom_rule");
      expect(workspaceItem.textContent).toContain("workspace-rule");
      expect(workspaceItem.querySelector<HTMLButtonElement>('[data-slot="feedback-promotion-submit"]')?.disabled).toBe(false);

      await act(async () => pending.resolve(json({ value: "ok", feedback_updated: 4, rules: {} })));
      await flush();

      expect(candidateItem(view.container, "custom_rule").textContent).toContain("workspace-rule");
      expect(view.container.textContent).not.toContain(
        t("en", "insights.quality.promotionSuccess", { count: 4 }),
      );
      expect(view.container.textContent).not.toContain(t("en", "insights.quality.promotionFailed"));
      expect(
        candidateItem(view.container, "custom_rule").querySelector<HTMLButtonElement>(
          '[data-slot="feedback-promotion-submit"]',
        )?.disabled,
      ).toBe(false);
    } finally {
      await view.close();
    }
  });

  test("renders candidate details without edit or promote controls when canManage is false", async () => {
    const view = await mountNode(
      createElement(FeedbackPromotionCandidatesCard, {
        locale: "zh_CN",
        scope: { kind: "target", targetId: "t-1" },
        canManage: false,
      }),
      { fetchImpl: recordingFetch([], async () => json(CANDIDATES)) },
    );
    try {
      const root = view.container.querySelector('[data-slot="feedback-promotion-candidates"]');
      expect(root?.querySelector("textarea")).toBeNull();
      expect(root?.querySelector("input")).toBeNull();
      expect(root?.querySelector('[role="combobox"]')).toBeNull();
      expect(root?.querySelector("button")).toBeNull();
      expect(root?.textContent).toContain("correctness");
      expect(root?.textContent).toContain("src/generated/client.ts");
      expect(root?.textContent).toContain(CANDIDATES.custom_rule[0]?.draftRuleText ?? "");
      expect(root?.textContent).toContain("Style preference only");
    } finally {
      await view.close();
    }
  });
});

describe("AppInsightsTab promotion candidates wiring", () => {
  test("mounts the card under QualityMetricsSection and keeps quality metrics when candidates fail", async () => {
    const view = await mountNode(
      createElement(AppInsightsTab, {
        locale: "en",
        scope: { kind: "target", targetId: "t-1" },
        search: SEARCH,
        onSearch: () => {},
      }),
      {
        fetchImpl: recordingFetch([], async (url) => {
          if (url.includes("/feedback/candidates")) return json({ error: "unavailable" }, 503);
          if (url.includes("token-usage")) return json(TOKEN_USAGE);
          return json(SUMMARY);
        }),
      },
    );
    try {
      const quality = view.container.querySelector('[data-slot="insights-quality"]');
      const card = view.container.querySelector('[data-slot="feedback-promotion-candidates"]');
      expect(view.container.querySelector('[data-slot="insights-kpi-strip"]')).toBeNull();
      expect(view.container.querySelector('[data-slot="token-usage-kpis"]')).toBeNull();
      expect(quality).not.toBeNull();
      expect(quality?.textContent).toContain("60.0%");
      expect(card).not.toBeNull();
      expect(card?.textContent).toContain(t("en", "insights.quality.promotionCandidatesLoadFailed"));
      const qualityIndex = [...(quality?.parentElement?.children ?? [])].indexOf(quality as Element);
      const cardIndex = [...(card?.parentElement?.children ?? [])].indexOf(card as Element);
      expect(quality?.parentElement).toBe(card?.parentElement);
      expect(cardIndex).toBeGreaterThan(qualityIndex);
    } finally {
      await view.close();
    }
  });

  test("derives manager capability from readBoot memberships when canManage is omitted", async () => {
    for (const role of ["member", "owner"] as const) {
      const view = await mountNode(
        createElement(AppInsightsTab, {
          locale: "en",
          scope: { kind: "target", targetId: "t-1" },
          search: SEARCH,
          onSearch: () => {},
        }),
        {
          boot: {
            locale: "en",
            login: "octocat",
            name: "Octo Cat",
            workspaceRef: "ws_one",
            memberships: [{ id: "ws_1", slug: "ws_one", name: "Workspace One", role, plan: "Free", planId: "free" }],
          },
          fetchImpl: recordingFetch([], async (url) => {
            if (url.includes("/feedback/candidates")) return json(CANDIDATES);
            if (url.includes("token-usage")) return json(TOKEN_USAGE);
            return json(SUMMARY);
          }),
        },
      );
      try {
        const card = view.container.querySelector('[data-slot="feedback-promotion-candidates"]');
        expect(card).not.toBeNull();
        if (role === "member") expect(card?.querySelectorAll('[data-slot="feedback-promotion-submit"]')).toHaveLength(0);
        else expect(card?.querySelectorAll('[data-slot="feedback-promotion-submit"]')).toHaveLength(2);
      } finally {
        await view.close();
      }
    }
  });
});
