import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { t } from "../../src/i18n";
import type { PullRequestFinding } from "../../src/spa/pages/data";
import {
  PullRequestDetailView,
  type RecordSections,
} from "../../src/spa/pages/PullRequestDetail";
import {
  FINDINGS,
  type DetailScene,
  jsonResponse,
  mountDetailView,
  mountView,
  page,
  press,
  recordsOf,
  scene,
} from "./pull-request-fixtures";

const copyButton = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>('[data-slot="copy-fix-prompt"]');
const feedbackNode = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('[data-slot="fix-prompt-feedback"]');

function findingRow(over: Partial<PullRequestFinding> & Pick<PullRequestFinding, "finding_id" | "severity">): PullRequestFinding {
  return {
    title: `Finding ${over.finding_id}`,
    file_path: "src/a.ts",
    line: 12,
    body: "Actionable body detail.",
    review_round: 1,
    ...over,
  };
}

describe("PR detail Copy Fix Prompt action", () => {
  test("follows PR-level counts.findings even on nit pages or before findings load", async () => {
    const nitOnly = [findingRow({ finding_id: "n1", severity: "nit" })];
    const nitsMounted = await mountDetailView(scene({ findings: page(nitOnly) }));
    try {
      expect(copyButton(nitsMounted.container)).not.toBeNull();
    } finally {
      await nitsMounted.unmount();
    }

    const emptyMounted = await mountDetailView(scene({ findings: page([]) }));
    try {
      expect(copyButton(emptyMounted.container)).toBeNull();
    } finally {
      await emptyMounted.unmount();
    }

    const loadingScene = scene({ findings: page([findingRow({ finding_id: "m1", severity: "must-fix" })] ) });
    const baseRecords = recordsOf(loadingScene.pages);
    const records: RecordSections = {
      ...baseRecords,
      findings: { ...baseRecords.findings, status: "loading", page: null },
    };
    const loadingMounted = await mountView(
      createElement(PullRequestDetailView, {
        locale: "en",
        detail: loadingScene.detail,
        records,
        onEnsureSection: () => {},
        onLoadPage: () => {},
      }),
    );
    try {
      expect(copyButton(loadingMounted.container)).not.toBeNull();
    } finally {
      await loadingMounted.unmount();
    }
  });

  test("clipboard success writes an actionable prompt and shows distinct copied feedback", async () => {
    const { container, win, unmount } = await mountDetailView(scene());
    try {
      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: (text: string) => {
            written.push(text);
            return Promise.resolve();
          },
        },
      });
      const button = copyButton(container);
      expect(button).not.toBeNull();
      expect(button?.getAttribute("aria-label")).toBe(t("en", "pullRequests.fixPrompt.label"));
      expect(button?.textContent).toContain(t("en", "pullRequests.fixPrompt.label"));

      await press(win, button);
      await act(async () => {});

      expect(written).toHaveLength(1);
      expect(written[0]).toContain("[must-fix]");
      expect(written[0]).toContain(FINDINGS[0]!.title);
      expect(written[0]).not.toContain(FINDINGS[2]!.title);
      expect(written[0]).toContain("acme/web#133");

      const feedback = feedbackNode(container);
      expect(feedback?.getAttribute("role")).toBe("status");
      expect(feedback?.getAttribute("aria-live")).toBe("polite");
      expect(feedback?.getAttribute("data-outcome")).toBe("copied");
      expect(feedback?.textContent).toBe(t("en", "pullRequests.fixPrompt.copied"));
      expect(feedback?.className).toContain("text-(--tone-success-fg)");
      expect(button?.textContent).toContain(t("en", "pullRequests.fixPrompt.copied"));
    } finally {
      await unmount();
    }
  });

  test("clipboard rejection shows failure feedback and NEVER claims copied", async () => {
    const { container, win, unmount } = await mountDetailView(scene());
    try {
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error("denied")) },
      });
      await press(win, copyButton(container));
      await act(async () => {});

      const feedback = feedbackNode(container);
      expect(feedback?.getAttribute("data-outcome")).toBe("failed");
      expect(feedback?.textContent).toBe(t("en", "pullRequests.fixPrompt.failed"));
      expect(feedback?.className).toContain("text-(--tone-danger-fg)");
      expect(container.textContent ?? "").not.toContain(t("en", "pullRequests.fixPrompt.copied"));
    } finally {
      await unmount();
    }
  });

  test("clipboard unavailable or throwing synchronously shows failure feedback, not copied", async () => {
    for (const value of [undefined, { writeText: () => { throw new Error("blocked"); } }]) {
      const { container, win, unmount } = await mountDetailView(scene());
      try {
        Object.defineProperty(win.navigator, "clipboard", { configurable: true, value });
        await press(win, copyButton(container));
        await act(async () => {});

        const feedback = feedbackNode(container);
        expect(feedback?.getAttribute("data-outcome")).toBe("failed");
        expect(feedback?.textContent).toBe(t("en", "pullRequests.fixPrompt.failed"));
        expect(container.textContent ?? "").not.toContain(t("en", "pullRequests.fixPrompt.copied"));
      } finally {
        await unmount();
      }
    }
  });

  test("multi-page PR copies the full unfiltered actionable set ordered by severity", async () => {
    const items = [
      ...Array.from({ length: 45 }, (_, i) =>
        findingRow({ finding_id: `may-${i}`, severity: "may-fix", title: `may title ${i}` }),
      ),
      ...Array.from({ length: 3 }, (_, i) =>
        findingRow({ finding_id: `nit-${i}`, severity: "nit", title: `nit title ${i}` }),
      ),
      findingRow({ finding_id: "s1", severity: "should-fix", title: "should page one A" }),
      findingRow({ finding_id: "s2", severity: "should-fix", title: "should page one B" }),
      ...Array.from({ length: 5 }, (_, i) =>
        findingRow({ finding_id: `must-${i}`, severity: "must-fix", title: `must page two ${i}` }),
      ),
      ...Array.from({ length: 5 }, (_, i) =>
        findingRow({ finding_id: `s2-${i}`, severity: "should-fix", title: `should page two ${i}` }),
      ),
    ];
    const s = scene({ findings: page(items.slice(0, 50), 60) }, {}, undefined, 5);
    const requests: URL[] = [];
    const { container, win, unmount } = await mountViewWithFetch(s, (url) => {
      requests.push(url);
      const offset = Number(url.searchParams.get("offset") ?? "0");
      return jsonResponse({ items: items.slice(offset, offset + 50), total: 60, limit: 50 });
    });
    try {
      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
      });
      await press(win, copyButton(container));
      await act(async () => {});
      await act(async () => {});

      expect(requests).toHaveLength(2);
      expect(requests.map((url) => Number(url.searchParams.get("offset")))).toEqual([0, 50]);
      for (const url of requests) {
        expect(url.searchParams.get("limit")).toBe("50");
        expect(url.searchParams.has("severity")).toBe(false);
      }

      expect(written).toHaveLength(1);
      const prompt = written[0]!;
      const expectedOrder = [
        ...[0, 1, 2, 3, 4].map((i) => `must page two ${i}`),
        "should page one A",
        "should page one B",
        ...[0, 1, 2, 3, 4].map((i) => `should page two ${i}`),
        ...Array.from({ length: 45 }, (_, i) => `may title ${i}`),
      ];
      let previous = -1;
      for (const title of expectedOrder) {
        const index = prompt.indexOf(title);
        expect(index).toBeGreaterThan(previous);
        previous = index;
      }
      for (let i = 0; i < 3; i += 1) expect(prompt).not.toContain(`nit title ${i}`);
      expect(feedbackNode(container)?.getAttribute("data-outcome")).toBe("copied");
    } finally {
      await unmount();
    }
  });

  test("nit-only current page/filter still offers copy and fetches unfiltered findings", async () => {
    const currentNit = findingRow({ finding_id: "n-page", severity: "nit", title: "Filtered page nit" });
    const s = scene({ findings: page([currentNit], 5) }, {}, undefined, 2);
    const records = recordsOf(s.pages, 0, "nit");
    const all = [
      currentNit,
      findingRow({ finding_id: "m-all", severity: "must-fix", title: "Hidden must fix" }),
      findingRow({ finding_id: "s-all", severity: "should-fix", title: "Hidden should fix" }),
      findingRow({ finding_id: "n2", severity: "nit", title: "Other nit" }),
      findingRow({ finding_id: "may-all", severity: "may-fix", title: "Hidden may fix" }),
    ];
    const requests: URL[] = [];
    const { container, win, unmount } = await mountViewWithFetch(
      s,
      (url) => {
        requests.push(url);
        return jsonResponse({ items: all, total: 5, limit: 50 });
      },
      records,
    );
    try {
      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
      });
      expect(copyButton(container)).not.toBeNull();
      await press(win, copyButton(container));
      await act(async () => {});
      await act(async () => {});

      expect(requests).toHaveLength(1);
      expect(requests[0]!.searchParams.has("severity")).toBe(false);
      expect(written).toHaveLength(1);
      expect(written[0]).toContain("Hidden must fix");
      expect(written[0]).toContain("Hidden should fix");
      expect(written[0]).toContain("Hidden may fix");
      expect(written[0]).not.toContain("Filtered page nit");
      expect(written[0]).not.toContain("Other nit");
    } finally {
      await unmount();
    }
  });

  test("findings fetch failure, parse failure, or nit-only result shows failed feedback and never copies", async () => {
    const nit = findingRow({ finding_id: "only-nit", severity: "nit" });
    const s = scene({ findings: page([nit], 1) });
    for (const respond of [
      () => Promise.reject(new Error("network down")),
      () => Promise.resolve(jsonResponse({ items: "broken", total: "bad" })),
      () => Promise.resolve(jsonResponse({ items: [nit], total: 1, limit: 50 })),
    ]) {
      const { container, win, unmount } = await mountViewWithFetch(s, respond);
      try {
        const written: string[] = [];
        Object.defineProperty(win.navigator, "clipboard", {
          configurable: true,
          value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
        });
        await press(win, copyButton(container));
        await act(async () => {});
        await act(async () => {});

        expect(written).toHaveLength(0);
        const feedback = feedbackNode(container);
        expect(feedback?.getAttribute("data-outcome")).toBe("failed");
        expect(feedback?.textContent).toBe(t("en", "pullRequests.fixPrompt.failed"));
        expect(container.textContent ?? "").not.toContain(t("en", "pullRequests.fixPrompt.copied"));
      } finally {
        await unmount();
      }
    }
  });
});

async function mountViewWithFetch(
  s: DetailScene,
  handler: (url: URL) => Response | Promise<Response>,
  records: RecordSections = recordsOf(s.pages),
) {
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    return handler(url);
  }) as typeof fetch;
  return mountView(
    createElement(PullRequestDetailView, {
      locale: "en",
      detail: s.detail,
      scope: { kind: "target", targetId: "1" },
      records,
      onEnsureSection: () => {},
      onLoadPage: () => {},
    }),
    { fetch: fetchImpl },
  );
}
