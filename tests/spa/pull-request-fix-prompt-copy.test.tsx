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

  test("scope and format selectors default to all + markdown and keep default output", async () => {
    const { container, win, unmount } = await mountDetailView(scene());
    try {
      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
      });
      const scopeTrigger = scopeSelector(container);
      const formatTrigger = formatSelector(container);
      expect(scopeTrigger?.getAttribute("aria-label")).toBe(t("en", "pullRequests.fixPrompt.scopeLabel"));
      expect(scopeTrigger?.textContent).toContain(t("en", "pullRequests.fixPrompt.scopeAll"));
      expect(formatTrigger?.getAttribute("aria-label")).toBe(t("en", "pullRequests.fixPrompt.formatLabel"));
      expect(formatTrigger?.textContent).toContain(t("en", "pullRequests.fixPrompt.formatMarkdown"));

      await press(win, copyButton(container));
      await act(async () => {});
      await act(async () => {});
      expect(written).toHaveLength(1);
      expect(written[0]!.startsWith("```")).toBe(true);
      expect(written[0]).toContain("[must-fix]");
      expect(written[0]).toContain(FINDINGS[0]!.title);
      expect(written[0]).not.toContain(FINDINGS[2]!.title);
      expect(feedbackNode(container)?.getAttribute("data-outcome")).toBe("copied");
    } finally {
      await unmount();
    }
  });

  test("choosing scope and format changes clipboard output and still fetches unfiltered pages", async () => {
    const items = [
      ...FINDINGS,
      findingRow({ finding_id: "m-extra", severity: "must-fix", title: "Extra must fix" }),
    ];
    const s = scene({ findings: page(items, items.length) });
    const { container, win, unmount } = await mountViewWithFetch(s, (url) => {
      expect(url.searchParams.has("severity")).toBe(false);
      const offset = Number(url.searchParams.get("offset") ?? "0");
      return jsonResponse({ items: items.slice(offset, offset + 50), total: items.length, limit: 50 });
    });
    try {
      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
      });

      await chooseOption(win, container, t("en", "pullRequests.fixPrompt.scopeLabel"), t("en", "pullRequests.fixPrompt.scopeMustFix"));
      await chooseOption(win, container, t("en", "pullRequests.fixPrompt.formatLabel"), t("en", "pullRequests.fixPrompt.formatJson"));
      await press(win, copyButton(container));
      await act(async () => {});
      await act(async () => {});

      expect(written).toHaveLength(1);
      const parsed = JSON.parse(written[0]!) as { pr: number; head_sha: string; findings: Array<Record<string, unknown>> };
      expect(Object.keys(parsed).sort()).toEqual(["findings", "head_sha", "pr"]);
      expect(parsed.pr).toBe(133);
      expect(parsed.head_sha).toBe(s.detail.pull_request.head_sha);
      expect(parsed.findings.map((item) => item.title)).toEqual(["Use a parameterized query", "Extra must fix"]);
      expect(parsed.findings[0]).not.toHaveProperty("finding_id");
      expect(parsed.findings[0]).not.toHaveProperty("review_round");
      expect(feedbackNode(container)?.getAttribute("data-outcome")).toBe("copied");

      await chooseOption(win, container, t("en", "pullRequests.fixPrompt.scopeLabel"), t("en", "pullRequests.fixPrompt.scopeShouldFix"));
      await chooseOption(win, container, t("en", "pullRequests.fixPrompt.formatLabel"), t("en", "pullRequests.fixPrompt.formatChecklist"));
      await press(win, copyButton(container));
      await act(async () => {});
      await act(async () => {});

      expect(written).toHaveLength(2);
      const lines = written[1]!.split("\n");
      expect(lines).toHaveLength(3);
      expect(lines.every((line) => line.startsWith("- [ ] "))).toBe(true);
      expect(lines[0]).toContain(FINDINGS[0]!.title);
      expect(lines[2]).toContain(FINDINGS[1]!.title);
      expect(written[1]).not.toContain(FINDINGS[2]!.title);
      expect(written[1]).not.toContain("String interpolation reaches the SQL engine.");
    } finally {
      await unmount();
    }
  });

  test("must-fix scope with zero must-fix findings disables copy and shows the empty hint", async () => {
    const items = [
      findingRow({ finding_id: "s-only", severity: "should-fix", title: "Only should fix" }),
      findingRow({ finding_id: "n-only", severity: "nit", title: "Only nit" }),
    ];
    const { container, win, fetches, unmount } = await mountDetailView(scene({ findings: page(items) }));
    try {
      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
      });
      await chooseOption(win, container, t("en", "pullRequests.fixPrompt.scopeLabel"), t("en", "pullRequests.fixPrompt.scopeMustFix"));

      expect(copyButton(container)?.disabled).toBe(true);
      const hint = container.querySelector<HTMLElement>('[data-slot="fix-prompt-scope-hint"]');
      expect(hint?.textContent).toBe(t("en", "pullRequests.fixPrompt.emptyScope"));

      const readsBeforeCopy = fetches.filter((url) => url.includes("/findings?")).length;
      await press(win, copyButton(container));
      await act(async () => {});
      expect(written).toHaveLength(0);
      expect(fetches.filter((url) => url.includes("/findings?"))).toHaveLength(readsBeforeCopy);
      expect(feedbackNode(container)?.getAttribute("data-outcome")).not.toBe("copied");
    } finally {
      await unmount();
    }
  });

  test("should-fix scope with no matches after full fetch shows the empty hint and never copies", async () => {
    const nitOnly = [findingRow({ finding_id: "only-nit", severity: "nit", title: "Lonely nit" })];
    const { container, win, unmount } = await mountDetailView(scene({ findings: page(nitOnly) }));
    try {
      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
      });
      await chooseOption(win, container, t("en", "pullRequests.fixPrompt.scopeLabel"), t("en", "pullRequests.fixPrompt.scopeShouldFix"));
      expect(copyButton(container)?.disabled).toBe(false);
      expect(container.querySelector('[data-slot="fix-prompt-scope-hint"]')).toBeNull();

      await press(win, copyButton(container));
      await act(async () => {});
      await act(async () => {});

      expect(written).toHaveLength(0);
      const hint = container.querySelector<HTMLElement>('[data-slot="fix-prompt-scope-hint"]');
      expect(hint?.textContent).toBe(t("en", "pullRequests.fixPrompt.emptyScope"));
      expect(feedbackNode(container)?.getAttribute("data-outcome")).not.toBe("copied");
      expect(container.textContent ?? "").not.toContain(t("en", "pullRequests.fixPrompt.copied"));
    } finally {
      await unmount();
    }
  });
});

const scopeSelector = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>(`[role="combobox"][aria-label="${t("en", "pullRequests.fixPrompt.scopeLabel")}"]`);
const formatSelector = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>(`[role="combobox"][aria-label="${t("en", "pullRequests.fixPrompt.formatLabel")}"]`);

async function chooseOption(
  win: Parameters<typeof press>[0],
  container: HTMLElement,
  label: string,
  optionText: string,
): Promise<void> {
  await press(win, container.querySelector(`[role="combobox"][aria-label="${label}"]`));
  const option = [...win.document.querySelectorAll('[role="option"]')].find(
    (row) => row.textContent === optionText,
  );
  expect(option).toBeDefined();
  await press(win, option as unknown as Element);
}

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
