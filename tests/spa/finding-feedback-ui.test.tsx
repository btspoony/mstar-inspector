import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import {
  parseFeedbackCandidates,
  parseFindingFeedback,
  parseFindingFeedbackList,
  parsePromoteFeedbackResult,
  parsePullRequestFinding,
  scopedFeedbackCandidatesUrl,
  scopedFeedbackPromoteUrl,
  scopedFindingFeedbackUrl,
  scopedPullRequestFeedbackUrl,
  type FeedbackCandidates,
  type FindingFeedback,
  type PullRequestFinding,
  type ReadScope,
} from "../../src/spa/pages/data";
import { PullRequestDetail, PullRequestDetailView } from "../../src/spa/pages/PullRequestDetail";
import {
  detailFetch,
  jsonResponse,
  mountView,
  page,
  press,
  recordsOf,
  scene,
} from "./pull-request-fixtures";

const findingRow = (over: Partial<PullRequestFinding> = {}): PullRequestFinding => ({
  finding_id: "f-1",
  severity: "must-fix",
  title: "Use a parameterized query",
  file_path: "src/db.ts",
  line: 42,
  body: "String interpolation reaches the SQL engine.",
  review_round: 1,
  review_finding_id: "rf-1",
  ...over,
});

const feedbackRow = (over: Partial<FindingFeedback> = {}): FindingFeedback => ({
  id: "fb-1",
  workspaceId: "ws-1",
  targetId: "target-9",
  reviewFindingId: "rf-1",
  owner: "acme",
  repo: "web",
  prNumber: 133,
  findingId: "f-1",
  signal: "helpful",
  note: null,
  category: "correctness",
  filePath: "src/db.ts",
  mergeClass: "must-fix",
  createdBy: "alice",
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedBy: "alice",
  updatedAt: "2026-12-27T00:00:00.000Z",
  promotedAt: null,
  promotedKind: null,
  promotedValue: null,
  promotedScope: null,
  ...over,
});

const RULES = { customRules: "rule", pathIgnoreGlobs: [], targetBranches: [], outputLanguage: "auto" };

type StubCall = { url: URL; method: string; body: Record<string, unknown> | null; init?: RequestInit };

async function mountContainer(options: {
  findings?: PullRequestFinding[];
  initialFeedback?: FindingFeedback[];
  scope?: ReadScope;
  canManage?: boolean;
  locale?: "en" | "zh_CN";
  onFeedbackRequest?: (call: StubCall) => Promise<Response> | Response | undefined;
}) {
  const findings = options.findings ?? [findingRow()];
  const sceneValue = scene({ findings: page(findings) });
  const base = detailFetch(() => sceneValue);
  const calls: StubCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null;
    const isFeedbackCall =
      url.pathname.endsWith("/feedback") || url.pathname.endsWith("/feedback/promote");
    if (isFeedbackCall) {
      const call: StubCall = { url, method, body, init };
      calls.push(call);
      const custom = await options.onFeedbackRequest?.(call);
      if (custom !== undefined) return custom;
      if (method === "GET" && url.pathname.includes("/pull-requests/")) {
        return jsonResponse({ items: options.initialFeedback ?? [] });
      }
      if (method === "DELETE") return jsonResponse({ deleted: true });
    }
    return base.fetch(input, init);
  }) as unknown as typeof globalThis.fetch;
  const pr = sceneValue.detail.pull_request;
  const mounted = await mountView(
    createElement(PullRequestDetail, {
      locale: options.locale ?? "en",
      scope: options.scope ?? { kind: "target", targetId: "1" },
      prKey: `${pr.owner}/${pr.repo}/${pr.number}`,
      prRef: { owner: pr.owner, repo: pr.repo, number: pr.number },
      onBack: () => {},
      canManage: options.canManage ?? true,
    }),
    { fetch: fetchImpl },
  );
  return { ...mounted, calls };
}

const signalButtons = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLButtonElement>('[data-slot="finding-feedback-signal"]')];

const signalButton = (root: ParentNode, signal: string) =>
  signalButtons(root).find((button) => button.dataset.signal === signal);

const promoteButton = (root: ParentNode) =>
  root.querySelector<HTMLButtonElement>('[data-slot="finding-feedback-promote"]');

async function flush(times = 4) {
  for (let i = 0; i < times; i += 1) await act(async () => {});
}

const dispatchPointer = (win: Window, target: Element | null | undefined, type: string) => {
  target?.dispatchEvent(
    new win.PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerType: "mouse",
    }) as unknown as Event,
  );
};

const dispatchMouse = (win: Window, target: Element | null | undefined, type: string) => {
  target?.dispatchEvent(
    new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }) as unknown as Event,
  );
};

async function openSelect(win: Window, trigger: Element | null | undefined) {
  await act(async () => {
    dispatchPointer(win, trigger, "pointerdown");
    dispatchMouse(win, trigger, "click");
  });
}

async function chooseSelect(win: Window, trigger: Element | null | undefined, optionText: string) {
  await openSelect(win, trigger);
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

function typeInto(win: Window, element: Element | null | undefined, value: string) {
  expect(element).toBeDefined();
  const proto = element?.tagName === "TEXTAREA" ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
  element?.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
}

describe("finding feedback data layer", () => {
  test("parsePullRequestFinding preserves review_finding_id and omits it for legacy payloads", () => {
    const legacy = { ...findingRow(), review_finding_id: undefined };
    delete legacy.review_finding_id;
    const parsedLegacy = parsePullRequestFinding(legacy);
    expect(parsedLegacy).not.toBeNull();
    expect(parsedLegacy !== null && "review_finding_id" in parsedLegacy).toBe(false);
    expect(parsePullRequestFinding(findingRow())?.review_finding_id).toBe("rf-1");
    expect(parsePullRequestFinding(findingRow({ review_finding_id: 42 as never }))?.review_finding_id).toBeUndefined();
  });

  test("feedback, candidates, and promote parsers validate wire payloads", () => {
    const row = feedbackRow();
    expect(parseFindingFeedback(row)).toEqual(row);
    expect(parseFindingFeedback({ ...row, signal: "thumbs_up" })).toBeNull();
    expect(parseFindingFeedbackList({ items: [row] })).toEqual([row]);
    expect(parseFindingFeedbackList({ items: "nope" })).toBeNull();
    expect(parseFindingFeedbackList({})).toBeNull();

    const candidates: FeedbackCandidates = {
      path_ignore: [
        { kind: "path_ignore", key: "src/db.ts", filePath: "src/db.ts", count: 2, feedbackIds: ["fb-1"], signals: ["false_positive"] },
      ],
      custom_rule: [
        { kind: "custom_rule", key: "correctness", category: "correctness", mergeClass: "must-fix", count: 3, feedbackIds: ["fb-1"], sampleNotes: ["fp"], draftRuleText: "Stop flagging" },
      ],
    };
    expect(parseFeedbackCandidates(candidates)).toEqual(candidates);
    expect(parseFeedbackCandidates({ path_ignore: [], custom_rule: "x" })).toBeNull();

    const promoted = { value: "rule text", feedback_updated: 1, rules: RULES };
    expect(parsePromoteFeedbackResult(promoted)).toEqual(promoted);
    expect(parsePromoteFeedbackResult({ value: 1, feedback_updated: 1, rules: {} })).toBeNull();
  });

  test("scoped feedback and promote URL builders encode segments and scope", () => {
    expect(
      scopedPullRequestFeedbackUrl("/dashboard", { kind: "workspace" }, { owner: "a/b", repo: "web", number: 7 }),
    ).toBe("/dashboard/api/pull-requests/a%2Fb/web/7/feedback");
    expect(
      scopedPullRequestFeedbackUrl("/dashboard", { kind: "target", targetId: "t 1" }, { owner: "acme", repo: "web", number: 7 }),
    ).toBe("/dashboard/api/targets/t%201/pull-requests/acme/web/7/feedback");
    expect(scopedFindingFeedbackUrl("/dashboard", "rf/a b")).toBe("/dashboard/api/findings/rf%2Fa%20b/feedback");
    expect(scopedFeedbackCandidatesUrl("/dashboard", { kind: "workspace" })).toBe("/dashboard/api/feedback/candidates");
    expect(scopedFeedbackCandidatesUrl("/dashboard", { kind: "target", targetId: "t1" }, 10)).toBe(
      "/dashboard/api/targets/t1/feedback/candidates?limit=10",
    );
    expect(scopedFeedbackPromoteUrl("/dashboard")).toBe("/dashboard/api/feedback/promote");
  });
});

describe("PullRequestDetailView feedback controls (standalone/static)", () => {
  test("renders nothing feedback-related without review_finding_id or feedback props", () => {
    const s = scene({ findings: page([findingRow({ review_finding_id: undefined })]) });
    const html = renderToStaticMarkup(
      createElement(PullRequestDetailView, {
        locale: "en",
        detail: s.detail,
        scope: { kind: "target", targetId: "1" },
        records: recordsOf(s.pages),
        onEnsureSection: () => {},
        onLoadPage: () => {},
        canManage: true,
      }),
    );
    expect(html).not.toContain('data-slot="finding-feedback"');
  });

  test("non-managers get disabled controls and a read-only badge in EN and ZH", async () => {
    const s = scene({ findings: page([findingRow()]) });
    for (const locale of ["en", "zh_CN"] as const) {
      let toggled = 0;
      const mounted = await mountView(
        createElement(PullRequestDetailView, {
          locale,
          detail: s.detail,
          scope: { kind: "target", targetId: "1" },
          records: recordsOf(s.pages),
          onEnsureSection: () => {},
          onLoadPage: () => {},
          canManage: false,
          feedback: [feedbackRow({ signal: "false_positive" })],
          onToggleFeedback: () => {
            toggled += 1;
          },
        }),
      );
      try {
        const buttons = signalButtons(mounted.container);
        expect(buttons).toHaveLength(4);
        expect(buttons.every((button) => button.disabled)).toBe(true);
        expect(buttons.find((b) => b.dataset.signal === "false_positive")?.getAttribute("aria-pressed")).toBe("true");
        const readonly = mounted.container.querySelector('[data-slot="finding-feedback-readonly"]');
        expect(readonly?.textContent).toBe(t(locale, "pullRequests.feedback.readonly"));
        expect(promoteButton(mounted.container)).toBeNull();
        await press(mounted.win, buttons[0]);
        expect(toggled).toBe(0);
      } finally {
        await mounted.unmount();
      }
    }
  });

  test("ZH copy labels the four signals and promote button, and busy map locks controls", () => {
    const s = scene({ findings: page([findingRow()]) });
    const html = renderToStaticMarkup(
      createElement(PullRequestDetailView, {
        locale: "zh_CN",
        detail: s.detail,
        scope: { kind: "target", targetId: "1" },
        records: recordsOf(s.pages),
        onEnsureSection: () => {},
        onLoadPage: () => {},
        canManage: true,
        feedback: [feedbackRow({ signal: "intentional" })],
        feedbackBusy: { "rf-1": true },
      }),
    );
    expect(html).toContain("有帮助");
    expect(html).toContain("误报");
    expect(html).toContain("有意为之");
    expect(html).toContain("噪音");
    expect(html).toContain(t("zh_CN", "pullRequests.feedback.promote"));
    expect(html.match(/disabled=""/g)?.length).toBeGreaterThanOrEqual(4);
  });

  test("promote panel defaults to path_ignore with file path draft when category is empty and omits target scope when unknown", async () => {
    const s = scene({ findings: page([findingRow()]) });
    const inputs: Array<Record<string, unknown>> = [];
    const mounted = await mountView(
      createElement(PullRequestDetailView, {
        locale: "en",
        detail: s.detail,
        scope: { kind: "workspace" },
        records: recordsOf(s.pages),
        onEnsureSection: () => {},
        onLoadPage: () => {},
        canManage: true,
        feedback: [feedbackRow({ signal: "noisy_style", category: null, targetId: "" })],
        onPromoteFeedback: (_row, input) => {
          inputs.push(input as unknown as Record<string, unknown>);
          return true;
        },
      }),
    );
    try {
      await press(mounted.win, promoteButton(mounted.container));
      const panel = mounted.container.querySelector('[data-slot="finding-feedback-promote-panel"]');
      expect(panel).not.toBeNull();
      const kindTrigger = panel?.querySelector(`[aria-label="${t("en", "pullRequests.feedback.promoteKind")}"]`);
      const scopeTrigger = panel?.querySelector(`[aria-label="${t("en", "pullRequests.feedback.promoteScope")}"]`);
      expect(kindTrigger?.textContent).toContain(t("en", "pullRequests.feedback.promoteKindPathIgnore"));
      expect(scopeTrigger?.textContent).toContain(t("en", "pullRequests.feedback.promoteScopeWorkspace"));
      expect(panel?.querySelector<HTMLInputElement>('[data-slot="finding-feedback-promote-value"]')?.value).toBe("src/db.ts");

      await openSelect(mounted.win, scopeTrigger);
      const optionTexts = [...(mounted.win.document as unknown as Document).querySelectorAll('[role="option"]')].map((node) => node.textContent?.trim());
      expect(optionTexts).toContain(t("en", "pullRequests.feedback.promoteScopeWorkspace"));
      expect(optionTexts).not.toContain(t("en", "pullRequests.feedback.promoteScopeTarget"));
      await act(async () => {
        (mounted.win.document as unknown as Document).dispatchEvent(
          new mounted.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event,
        );
      });

      const submit = [...(panel?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent === t("en", "pullRequests.feedback.promoteSubmit"),
      );
      await press(mounted.win, submit);
      await flush();
      expect(inputs).toEqual([
        { scope: "workspace", kind: "path_ignore", value: "src/db.ts" },
      ]);
      expect(mounted.container.querySelector('[data-slot="finding-feedback-promote-panel"]')).toBeNull();
    } finally {
      await mounted.unmount();
    }
  });
});

describe("PullRequestDetail feedback wiring (mounted)", () => {
  test("loads PR feedback, POSTs on click, DELETEs on active click, and updates aria-pressed", async () => {
    const initial = feedbackRow({ signal: "intentional" });
    const view = await mountContainer({
      initialFeedback: [initial],
      onFeedbackRequest: (call) => {
        if (call.method === "POST") {
          const signal = String(call.body?.signal) as FindingFeedback["signal"];
          return jsonResponse({ feedback: feedbackRow({ signal, updatedAt: "2026-12-27T01:00:00.000Z" }) });
        }
        return undefined;
      },
    });
    try {
      expect(
        view.container.querySelectorAll('[data-slot="finding-feedback-signal"]').length,
      ).toBe(4);
      expect(signalButton(view.container, "intentional")?.getAttribute("aria-pressed")).toBe("true");
      expect(signalButton(view.container, "helpful")?.getAttribute("aria-pressed")).toBe("false");

      await press(view.win, signalButton(view.container, "helpful"));
      await flush();
      const posts = view.calls.filter((call) => call.method === "POST");
      expect(posts).toHaveLength(1);
      expect(posts[0]?.url.pathname).toBe("/dashboard/api/findings/rf-1/feedback");
      expect(posts[0]?.body).toEqual({ signal: "helpful" });
      expect(signalButton(view.container, "helpful")?.getAttribute("aria-pressed")).toBe("true");
      expect(signalButton(view.container, "intentional")?.getAttribute("aria-pressed")).toBe("false");

      await press(view.win, signalButton(view.container, "helpful"));
      await flush();
      const deletes = view.calls.filter((call) => call.method === "DELETE");
      expect(deletes).toHaveLength(1);
      expect(deletes[0]?.url.pathname).toBe("/dashboard/api/findings/rf-1/feedback");
      expect(deletes[0]?.init?.credentials).toBe("same-origin");
      expect(
        signalButtons(view.container).every((button) => button.getAttribute("aria-pressed") === "false"),
      ).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("in-flight lock disables buttons and blocks double-submit; failed POST shows PageNotice error", async () => {
    const gate = Promise.withResolvers<Response>();
    let postCount = 0;
    let failNext = false;
    const view = await mountContainer({
      onFeedbackRequest: (call) => {
        if (call.method === "POST") {
          postCount += 1;
          if (failNext) return jsonResponse({ error: "bad signal" }, 400);
          return gate.promise;
        }
        return undefined;
      },
    });
    try {
      await press(view.win, signalButton(view.container, "helpful"));
      expect(signalButtons(view.container).every((button) => button.disabled)).toBe(true);
      await press(view.win, signalButton(view.container, "noisy_style"));
      expect(postCount).toBe(1);

      gate.resolve(jsonResponse({ feedback: feedbackRow({ signal: "helpful" }) }));
      await flush();
      expect(signalButtons(view.container).every((button) => !button.disabled)).toBe(true);
      expect(signalButton(view.container, "helpful")?.getAttribute("aria-pressed")).toBe("true");

      failNext = true;
      await press(view.win, signalButton(view.container, "false_positive"));
      await flush();
      expect(postCount).toBe(2);
      const alert = view.container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain(t("en", "pullRequests.feedback.recordFailed"));
      expect(signalButton(view.container, "helpful")?.getAttribute("aria-pressed")).toBe("true");
    } finally {
      await view.unmount();
    }
  });

  test("DELETE session redirect navigates to login", async () => {
    const view = await mountContainer({
      initialFeedback: [feedbackRow({ signal: "false_positive" })],
      onFeedbackRequest: (call) => {
        if (call.method === "DELETE") {
          const response = Response.error();
          Object.defineProperty(response, "type", { value: "opaqueredirect" });
          return response;
        }
        return undefined;
      },
    });
    const realReplace = view.win.location.replace.bind(view.win.location);
    const replaced: string[] = [];
    view.win.location.replace = (url: string | URL) => {
      replaced.push(String(url));
    };
    try {
      await press(view.win, signalButton(view.container, "false_positive"));
      await flush();
      expect(replaced).toEqual(["/dashboard/login"]);
      expect(signalButton(view.container, "false_positive")?.getAttribute("aria-pressed")).toBe("true");
    } finally {
      view.win.location.replace = realReplace;
      await view.unmount();
    }
  });

  test("DELETE failure shows error notice and keeps active signal", async () => {
    const view = await mountContainer({
      initialFeedback: [feedbackRow({ signal: "false_positive" })],
      onFeedbackRequest: (call) => {
        if (call.method === "DELETE") return jsonResponse({ error: "forbidden" }, 403);
        return undefined;
      },
    });
    try {
      await press(view.win, signalButton(view.container, "false_positive"));
      await flush();
      expect(view.calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
      expect(signalButton(view.container, "false_positive")?.getAttribute("aria-pressed")).toBe("true");
      expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(
        t("en", "pullRequests.feedback.recordFailed"),
      );
    } finally {
      await view.unmount();
    }
  });

  test("workspace-scoped PR promotes to a target rule via targetId on feedback, with edited draft, promoted badge and success PageNotice", async () => {
    const view = await mountContainer({
      scope: { kind: "workspace" },
      initialFeedback: [feedbackRow({ signal: "false_positive", targetId: "target-42" })],
      onFeedbackRequest: (call) => {
        if (call.method === "POST" && call.url.pathname === "/dashboard/api/feedback/promote") {
          return jsonResponse({ value: call.body?.value, feedback_updated: 1, rules: RULES });
        }
        return undefined;
      },
    });
    try {
      const promote = promoteButton(view.container);
      expect(promote).not.toBeNull();
      await press(view.win, promote);
      const panel = view.container.querySelector('[data-slot="finding-feedback-promote-panel"]');
      expect(panel).not.toBeNull();
      const kindTrigger = panel?.querySelector(`[aria-label="${t("en", "pullRequests.feedback.promoteKind")}"]`);
      const scopeTrigger = panel?.querySelector(`[aria-label="${t("en", "pullRequests.feedback.promoteScope")}"]`);
      expect(kindTrigger?.textContent).toContain(t("en", "pullRequests.feedback.promoteKindCustomRule"));
      expect(scopeTrigger?.textContent).toContain(t("en", "pullRequests.feedback.promoteScopeWorkspace"));
      const draft = `Stop flagging "correctness" findings unless they introduce a concrete defect.`;
      expect(panel?.querySelector<HTMLTextAreaElement>('[data-slot="finding-feedback-promote-value"]')?.value).toBe(draft);

      // Switching kind updates the deterministic draft.
      await chooseSelect(view.win, kindTrigger, t("en", "pullRequests.feedback.promoteKindPathIgnore"));
      expect(view.container.querySelector<HTMLInputElement>('[data-slot="finding-feedback-promote-value"]')?.value).toBe("src/db.ts");
      await chooseSelect(view.win, kindTrigger, t("en", "pullRequests.feedback.promoteKindCustomRule"));
      expect(view.container.querySelector<HTMLTextAreaElement>('[data-slot="finding-feedback-promote-value"]')?.value).toBe(draft);

      await chooseSelect(view.win, scopeTrigger, t("en", "pullRequests.feedback.promoteScopeTarget"));
      const customValue = "Ignore correctness formatting-only suggestions here.";
      await act(async () => {
        typeInto(view.win, view.container.querySelector('[data-slot="finding-feedback-promote-value"]'), customValue);
      });
      const submit = [...view.container.querySelectorAll<HTMLButtonElement>('[data-slot="finding-feedback-promote-panel"] button')].find(
        (button) => button.textContent === t("en", "pullRequests.feedback.promoteSubmit"),
      );
      await press(view.win, submit);
      await flush();

      const promotePosts = view.calls.filter((call) => call.url.pathname === "/dashboard/api/feedback/promote");
      expect(promotePosts).toHaveLength(1);
      expect(promotePosts[0]?.body).toEqual({
        scope: "target",
        target_id: "target-42",
        kind: "custom_rule",
        value: customValue,
        feedback_ids: ["fb-1"],
      });
      expect(view.container.querySelector('[data-slot="finding-feedback-promote-panel"]')).toBeNull();
      expect(view.container.querySelector('[data-slot="finding-feedback-promoted"]')?.textContent).toContain(
        t("en", "pullRequests.feedback.promoted"),
      );
      expect(view.container.querySelector('[role="status"]')?.textContent).toContain(
        t("en", "pullRequests.feedback.promoteSuccess"),
      );
    } finally {
      await view.unmount();
    }
  });

  test("failed promote keeps panel open and surfaces promoteFailed PageNotice without promoted badge", async () => {
    const view = await mountContainer({
      initialFeedback: [feedbackRow({ signal: "intentional" })],
      onFeedbackRequest: (call) => {
        if (call.method === "POST" && call.url.pathname === "/dashboard/api/feedback/promote") {
          return jsonResponse({ error: "invalid" }, 400);
        }
        return undefined;
      },
    });
    try {
      await press(view.win, promoteButton(view.container));
      expect(view.container.querySelector('[data-slot="finding-feedback-promote-panel"]')).not.toBeNull();
      const submit = [...view.container.querySelectorAll<HTMLButtonElement>('[data-slot="finding-feedback-promote-panel"] button')].find(
        (button) => button.textContent === t("en", "pullRequests.feedback.promoteSubmit"),
      );
      await press(view.win, submit);
      await flush();
      expect(view.container.querySelector('[data-slot="finding-feedback-promote-panel"]')).not.toBeNull();
      expect(view.container.querySelector('[data-slot="finding-feedback-promoted"]')).toBeNull();
      expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(
        t("en", "pullRequests.feedback.promoteFailed"),
      );
    } finally {
      await view.unmount();
    }
  });
});
