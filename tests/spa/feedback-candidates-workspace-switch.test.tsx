import { describe, expect, test } from "bun:test";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import {
  scopedFeedbackCandidatesUrl,
  scopedFeedbackPromoteUrl,
  type FeedbackCandidates,
} from "../../src/spa/pages/data";
import { FeedbackPromotionCandidatesCard } from "../../src/spa/pages/FeedbackPromotionCandidatesCard";
import { installDom } from "./dom";
import { press } from "./pull-request-fixtures";

const CANDIDATES_A: FeedbackCandidates = {
  path_ignore: [
    {
      kind: "path_ignore",
      key: "pi-ws-a",
      filePath: "src/ws-a.ts",
      count: 2,
      feedbackIds: ["fb-a1", "fb-a2"],
      signals: ["false_positive"],
    },
  ],
  custom_rule: [],
};

const CANDIDATES_B: FeedbackCandidates = {
  path_ignore: [
    {
      kind: "path_ignore",
      key: "pi-ws-b",
      filePath: "src/ws-b.ts",
      count: 1,
      feedbackIds: ["fb-b1"],
      signals: ["noisy_style"],
    },
  ],
  custom_rule: [],
};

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

async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) await act(async () => {});
}

async function mountCard(fetchImpl: typeof globalThis.fetch, url: string) {
  const { win, cleanup } = installDom(url);
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const element: ReactElement = createElement(FeedbackPromotionCandidatesCard, {
    locale: "en",
    scope: { kind: "workspace" },
    canManage: true,
  });
  await act(async () => root.render(element));
  await flush();
  return {
    container: container as unknown as HTMLElement,
    win: win as unknown as Window,
    close: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

async function switchPathname(win: Window, next: string): Promise<void> {
  await act(async () => {
    win.history.pushState(null, "", next);
    win.dispatchEvent(new win.PopStateEvent("popstate"));
  });
  await flush(2);
}

describe("FeedbackPromotionCandidatesCard workspace switch", () => {
  test("switching pathname clears ws-a candidates immediately and refetches against ws-b", async () => {
    const wsB = Promise.withResolvers<Response>();
    const calls: FetchCall[] = [];
    const view = await mountCard(
      recordingFetch(calls, (url) => {
        if (url.includes("/dashboard/ws-b/")) return wsB.promise;
        return json(CANDIDATES_A);
      }),
      "http://localhost/dashboard/ws-a/insights?section=quality",
    );
    const candidateCalls = () =>
      calls.filter((call) => call.url.includes("/feedback/candidates")).map((call) => call.url);
    try {
      expect(candidateCalls()).toEqual([
        scopedFeedbackCandidatesUrl("/dashboard/ws-a", { kind: "workspace" }),
      ]);
      expect(view.container.querySelector('[data-key="pi-ws-a"]')).not.toBeNull();
      expect(view.container.textContent).toContain("src/ws-a.ts");

      await switchPathname(view.win, "/dashboard/ws-b/insights?section=quality");

      expect(candidateCalls()).toEqual([
        scopedFeedbackCandidatesUrl("/dashboard/ws-a", { kind: "workspace" }),
        scopedFeedbackCandidatesUrl("/dashboard/ws-b", { kind: "workspace" }),
      ]);
      expect(view.container.querySelectorAll('[data-slot="feedback-promotion-candidate"]')).toHaveLength(0);
      expect(view.container.textContent).not.toContain("src/ws-a.ts");

      wsB.resolve(json(CANDIDATES_B));
      await flush();
      expect(view.container.querySelector('[data-key="pi-ws-b"]')).not.toBeNull();
      expect(view.container.textContent).toContain("src/ws-b.ts");
      expect(view.container.textContent).not.toContain("src/ws-a.ts");
    } finally {
      await view.close();
    }
  });

  test("an in-flight promote from ws-a is ignored after switching to ws-b", async () => {
    const promote = Promise.withResolvers<Response>();
    const calls: FetchCall[] = [];
    const view = await mountCard(
      recordingFetch(calls, (url, init) => {
        if (init?.method === "POST") return promote.promise;
        if (url.includes("/dashboard/ws-b/")) return json(CANDIDATES_B);
        return json(CANDIDATES_A);
      }),
      "http://localhost/dashboard/ws-a/insights?section=quality",
    );
    try {
      const submit = view.container.querySelector<HTMLButtonElement>('[data-slot="feedback-promotion-submit"]');
      expect(submit).not.toBeNull();
      await press(view.win, submit);
      const posts = () => calls.filter((call) => call.method === "POST");
      expect(posts()).toHaveLength(1);
      expect(posts()[0]?.url).toBe(scopedFeedbackPromoteUrl("/dashboard/ws-a"));

      await switchPathname(view.win, "/dashboard/ws-b/insights?section=quality");
      expect(view.container.querySelector('[data-key="pi-ws-a"]') === null).toBe(true);
      expect(view.container.querySelector('[data-key="pi-ws-b"]')).not.toBeNull();

      promote.resolve(json({ value: "src/ws-b.ts", feedback_updated: 2, rules: {} }));
      await flush();

      expect(view.container.querySelector('[data-key="pi-ws-b"]')).not.toBeNull();
      expect(view.container.textContent).not.toContain(
        t("en", "insights.quality.promotionSuccess", { count: 2 }),
      );
      expect(view.container.textContent).not.toContain(t("en", "insights.quality.promotionFailed"));
      const wsBSubmit = view.container.querySelector<HTMLButtonElement>('[data-slot="feedback-promotion-submit"]');
      expect(wsBSubmit?.disabled).toBe(false);
    } finally {
      await view.close();
    }
  });
});
