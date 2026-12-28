import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import { FixPromptDrawer } from "../../src/spa/components/FixPromptDrawer";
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
const docOf = (win: Window): Document => win.document as unknown as Document;
const drawerNode = (doc: Document) =>
  doc.querySelector<HTMLElement>('[data-slot="fix-prompt-drawer"]');
const feedbackNode = (doc: Document) =>
  doc.querySelector<HTMLElement>('[data-slot="fix-prompt-feedback"]');

const scopeSelector = (doc: Document) =>
  doc.querySelector<HTMLButtonElement>(
    `[role="combobox"][aria-label="${t("en", "pullRequests.fixPrompt.scopeLabel")}"]`,
  );
const formatSelector = (doc: Document) =>
  doc.querySelector<HTMLButtonElement>(
    `[role="combobox"][aria-label="${t("en", "pullRequests.fixPrompt.formatLabel")}"]`,
  );

function drawerCopyButton(doc: Document): HTMLButtonElement | undefined {
  return [...(drawerNode(doc)?.querySelectorAll("button") ?? [])].find(
    (button) => button.textContent?.trim() === t("en", "pullRequests.fixPrompt.copyAction"),
  );
}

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

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await act(async () => {});
}

async function openDrawer(win: Window, container: HTMLElement): Promise<Document> {
  await press(win, copyButton(container));
  await flush();
  const doc = docOf(win);
  expect(drawerNode(doc)).not.toBeNull();
  return doc;
}

async function chooseOption(
  win: Window,
  label: string,
  optionText: string,
): Promise<void> {
  await press(win, docOf(win).querySelector(`[role="combobox"][aria-label="${label}"]`));
  const option = [...docOf(win).querySelectorAll('[role="option"]')].find(
    (row) => row.textContent === optionText,
  );
  expect(option).toBeDefined();
  await press(win, option as unknown as Element);
  await flush();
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

  test("clicking opens the drawer without writing clipboard; drawer copy writes an actionable prompt with copied feedback", async () => {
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
      expect(button?.textContent?.trim()).toBe(
        t("en", "pullRequests.fixPrompt.labelWithCount", { count: FINDINGS.length }),
      );

      await press(win, button);
      await flush();

      const doc = docOf(win);
      expect(drawerNode(doc)).not.toBeNull();
      expect(written).toHaveLength(0);

      await press(win, drawerCopyButton(doc));
      await flush();

      expect(written).toHaveLength(1);
      expect(written[0]).toContain("[must-fix]");
      expect(written[0]).toContain(FINDINGS[0]!.title);
      expect(written[0]).toContain(FINDINGS[2]!.title);
      expect(written[0]).toContain("acme/web#133");

      const feedback = feedbackNode(doc);
      expect(feedback?.getAttribute("role")).toBe("status");
      expect(feedback?.getAttribute("aria-live")).toBe("polite");
      expect(feedback?.getAttribute("data-outcome")).toBe("copied");
      expect(feedback?.textContent).toBe(t("en", "pullRequests.fixPrompt.copied"));
      expect(feedback?.className).toContain("text-(--tone-success-fg)");
    } finally {
      await unmount();
    }
  });

  test("clipboard rejection in the drawer selects text and shows failed fallback, never copied", async () => {
    const { container, win, unmount } = await mountDetailView(scene());
    try {
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error("denied")) },
      });
      const doc = await openDrawer(win, container);
      await press(win, drawerCopyButton(doc));
      await flush();

      const feedback = feedbackNode(doc);
      expect(feedback?.getAttribute("data-outcome")).toBe("failed");
      expect(feedback?.textContent).toBe(t("en", "pullRequests.fixPrompt.selectFallback"));
      expect(feedback?.className).toContain("text-(--tone-danger-fg)");
      expect(doc.body.textContent ?? "").not.toContain(t("en", "pullRequests.fixPrompt.copied"));
    } finally {
      await unmount();
    }
  });

  test("clipboard unavailable or throwing synchronously in the drawer shows failed fallback, not copied", async () => {
    for (const value of [undefined, { writeText: () => { throw new Error("blocked"); } }]) {
      const { container, win, unmount } = await mountDetailView(scene());
      try {
        Object.defineProperty(win.navigator, "clipboard", { configurable: true, value });
        const doc = await openDrawer(win, container);
        await press(win, drawerCopyButton(doc));
        await flush();

        const feedback = feedbackNode(doc);
        expect(feedback?.getAttribute("data-outcome")).toBe("failed");
        expect(feedback?.textContent).toBe(t("en", "pullRequests.fixPrompt.selectFallback"));
        expect(doc.body.textContent ?? "").not.toContain(t("en", "pullRequests.fixPrompt.copied"));
      } finally {
        await unmount();
      }
    }
  });

  test("multi-page PR drawer fetches all pages for the override selection and orders by severity", async () => {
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
      expect(copyButton(container)?.textContent?.trim()).toBe("Copy Fix Prompt (60)");
      const doc = await openDrawer(win, container);
      expect(written).toHaveLength(0);
      await press(win, drawerCopyButton(doc));
      await flush();

      expect(requests.map((url) => url.searchParams.get("offset"))).toEqual(["0", "50"]);

      expect(written).toHaveLength(1);
      const prompt = written[0]!;
      const expectedOrder = [
        ...Array.from({ length: 5 }, (_, i) => `must page two ${i}`),
        "should page one A",
        "should page one B",
        ...Array.from({ length: 5 }, (_, i) => `should page two ${i}`),
        ...Array.from({ length: 45 }, (_, i) => `may title ${i}`),
        "nit title 0",
        "nit title 1",
        "nit title 2",
      ];
      let previous = -1;
      for (const title of expectedOrder) {
        const index = prompt.indexOf(title);
        expect(index).toBeGreaterThan(previous);
        previous = index;
      }
      expect(feedbackNode(doc)?.getAttribute("data-outcome")).toBe("copied");
    } finally {
      await unmount();
    }
  });

  test("nit-only current page/filter fetches unfiltered findings and applies selectionOverrides", async () => {
    const currentNit = findingRow({ finding_id: "n-page", severity: "nit", title: "Filtered page nit" });
    const baseScene = scene({ findings: page([currentNit], 5) }, {}, undefined, 2);
    const s: DetailScene = {
      ...baseScene,
      detail: { ...baseScene.detail, counts: { ...baseScene.detail.counts, findings: 20 } },
    };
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
      expect(records.findings.severity).toBe("nit");
      expect(records.findings.page?.total).toBe(5);
      expect(copyButton(container)?.textContent?.trim()).toBe("Copy Fix Prompt (20)");
      const checkbox = container.querySelector<HTMLInputElement>('[data-slot="finding-select"]');
      expect(checkbox?.checked).toBe(true);
      await act(async () => {
        checkbox!.click();
      });
      await flush();
      expect(checkbox?.checked).toBe(false);
      expect(copyButton(container)?.textContent?.trim()).toBe("Copy Fix Prompt (19)");

      const doc = await openDrawer(win, container);
      expect(doc.querySelector<HTMLElement>('[data-slot="fix-prompt-empty"]')).toBeNull();
      const textarea = doc.querySelector<HTMLTextAreaElement>('[data-slot="fix-prompt-textarea"]');
      expect(textarea?.value ?? "").not.toContain("Filtered page nit");
      expect(textarea?.value ?? "").toContain("Other nit");
      expect(textarea?.value ?? "").toContain("[nit]");
      expect(textarea?.value ?? "").toContain("Hidden must fix");
      expect(textarea?.value ?? "").toContain("Hidden should fix");
      expect(textarea?.value ?? "").toContain("Hidden may fix");
      await press(win, drawerCopyButton(doc));
      await flush();

      expect(requests).toHaveLength(1);
      expect(requests[0]?.searchParams.has("severity")).toBe(false);
      expect(written).toHaveLength(1);
      expect(written[0]).toBe(textarea?.value ?? "");
      expect(written[0]).not.toContain("Filtered page nit");
      expect(written[0]).toContain("Hidden must fix");
      expect(feedbackNode(doc)?.getAttribute("data-outcome")).toBe("copied");
    } finally {
      await unmount();
    }
  });

  test("findings fetch or parse failure in the drawer shows loadFailed with retry and never copies", async () => {
    const nit = findingRow({ finding_id: "only-nit", severity: "nit" });
    const s = scene({ findings: page([nit], 1) });
    for (const respond of [
      () => Promise.reject(new Error("network down")),
      () => Promise.resolve(jsonResponse({ items: "broken", total: "bad" })),
    ]) {
      const prRef = s.detail.pull_request;
      const fetchImpl = (async (input: RequestInfo | URL) => {
        void input;
        return respond();
      }) as typeof fetch;
      const { win, unmount } = await mountView(
        createElement(FixPromptDrawer, {
          open: true,
          onOpenChange: () => {},
          locale: "en",
          pr: {
            owner: prRef.owner,
            repo: prRef.repo,
            number: prRef.number,
            headSha: prRef.head_sha,
          },
          scope: { kind: "target", targetId: "1" },
        }),
        { fetch: fetchImpl },
      );
      try {
        const written: string[] = [];
        Object.defineProperty(win.navigator, "clipboard", {
          configurable: true,
          value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
        });
        await flush();

        const doc = docOf(win);
        expect(drawerNode(doc)?.textContent ?? "").toContain(
          t("en", "pullRequests.fixPrompt.loadFailed"),
        );
        expect(
          [...drawerNode(doc)!.querySelectorAll("button")].some(
            (row) => row.textContent?.trim() === t("en", "common.retry"),
          ),
        ).toBe(true);
        expect(written).toHaveLength(0);
        expect(doc.body.textContent ?? "").not.toContain(t("en", "pullRequests.fixPrompt.copied"));
      } finally {
        await unmount();
      }
    }
  });

  test("fetch-mode drawer (no selectedFindings) nit-only fetch result shows emptyScope and never copies", async () => {
    const nit = findingRow({ finding_id: "only-nit", severity: "nit" });
    const s = scene({ findings: page([nit], 1) });
    const prRef = s.detail.pull_request;
    const { win, unmount } = await mountView(
      createElement(FixPromptDrawer, {
        open: true,
        onOpenChange: () => {},
        locale: "en",
        pr: { owner: prRef.owner, repo: prRef.repo, number: prRef.number, headSha: prRef.head_sha },
        scope: { kind: "target", targetId: "1" },
      }),
      { fetch: (async () => jsonResponse({ items: [nit], total: 1, limit: 50 })) as unknown as typeof fetch },
    );
    try {
      await flush();
      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
      });
      const doc = docOf(win);
      expect(drawerNode(doc)).not.toBeNull();
      const empty = doc.querySelector<HTMLElement>('[data-slot="fix-prompt-empty"]');
      expect(empty?.textContent).toBe(t("en", "pullRequests.fixPrompt.emptyScope"));
      const copy = drawerCopyButton(doc);
      if (copy !== undefined && !copy.disabled) await press(win, copy);
      await flush();
      expect(written).toHaveLength(0);
      expect(doc.body.textContent ?? "").not.toContain(t("en", "pullRequests.fixPrompt.copied"));
    } finally {
      await unmount();
    }
  });

  test("drawer scope and format selectors default to all + markdown and preview/copy default output", async () => {
    const { container, win, unmount } = await mountDetailView(scene());
    try {
      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
      });
      const doc = await openDrawer(win, container);
      expect(scopeSelector(doc)?.getAttribute("aria-label")).toBe(t("en", "pullRequests.fixPrompt.scopeLabel"));
      expect(scopeSelector(doc)?.textContent).toContain(t("en", "pullRequests.fixPrompt.scopeAll"));
      expect(formatSelector(doc)?.getAttribute("aria-label")).toBe(t("en", "pullRequests.fixPrompt.formatLabel"));
      expect(formatSelector(doc)?.textContent).toContain(t("en", "pullRequests.fixPrompt.formatMarkdown"));

      const textarea = doc.querySelector<HTMLTextAreaElement>('[data-slot="fix-prompt-textarea"]');
      expect(textarea?.value.startsWith("```")).toBe(true);
      await press(win, drawerCopyButton(doc));
      await flush();

      expect(written).toHaveLength(1);
      expect(written[0]!.startsWith("```")).toBe(true);
      expect(written[0]).toBe(textarea?.value ?? "");
      expect(written[0]).toContain("[must-fix]");
      expect(written[0]).toContain(FINDINGS[0]!.title);
      expect(written[0]).toContain(FINDINGS[2]!.title);
      expect(feedbackNode(doc)?.getAttribute("data-outcome")).toBe("copied");
    } finally {
      await unmount();
    }
  });

  test("choosing scope and format in the drawer updates preview/copy without fetching extra pages", async () => {
    const items = [
      ...FINDINGS,
      findingRow({ finding_id: "m-extra", severity: "must-fix", title: "Extra must fix" }),
    ];
    const s = scene({ findings: page(items, items.length) });
    const requests: URL[] = [];
    const { container, win, unmount } = await mountViewWithFetch(s, (url) => {
      requests.push(url);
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

      const doc = await openDrawer(win, container);
      expect(requests).toHaveLength(1);
      const textareaValue = () =>
        doc.querySelector<HTMLTextAreaElement>('[data-slot="fix-prompt-textarea"]')?.value ?? "";

      await chooseOption(win, t("en", "pullRequests.fixPrompt.scopeLabel"), t("en", "pullRequests.fixPrompt.scopeMustFix"));
      await chooseOption(win, t("en", "pullRequests.fixPrompt.formatLabel"), t("en", "pullRequests.fixPrompt.formatJson"));
      await press(win, drawerCopyButton(doc));
      await flush();

      expect(written).toHaveLength(1);
      expect(textareaValue()).toBe(written[0]!);
      const parsed = JSON.parse(written[0]!) as { pr: number; head_sha: string; findings: Array<Record<string, unknown>> };
      expect(Object.keys(parsed).sort()).toEqual(["findings", "head_sha", "pr"]);
      expect(parsed.pr).toBe(133);
      expect(parsed.head_sha).toBe(s.detail.pull_request.head_sha);
      expect(parsed.findings.map((item) => item.title)).toEqual(["Use a parameterized query", "Extra must fix"]);
      expect(parsed.findings[0]).not.toHaveProperty("finding_id");
      expect(parsed.findings[0]).not.toHaveProperty("review_round");
      expect(feedbackNode(doc)?.getAttribute("data-outcome")).toBe("copied");

      await chooseOption(win, t("en", "pullRequests.fixPrompt.scopeLabel"), t("en", "pullRequests.fixPrompt.scopeShouldFix"));
      await chooseOption(win, t("en", "pullRequests.fixPrompt.formatLabel"), t("en", "pullRequests.fixPrompt.formatChecklist"));
      await press(win, drawerCopyButton(doc));
      await flush();

      expect(written).toHaveLength(2);
      const lines = written[1]!.split("\n");
      expect(lines).toHaveLength(3);
      expect(lines.every((line) => line.startsWith("- [ ] "))).toBe(true);
      expect(lines[0]).toContain(FINDINGS[0]!.title);
      expect(lines[2]).toContain(FINDINGS[1]!.title);
      expect(written[1]).not.toContain(FINDINGS[2]!.title);
      expect(written[1]).not.toContain("String interpolation reaches the SQL engine.");
      expect(requests).toHaveLength(1);
    } finally {
      await unmount();
    }
  });

  test("must-fix scope with zero must-fix findings shows emptyScope in drawer and never copies", async () => {
    const items = [
      findingRow({ finding_id: "s-only", severity: "should-fix", title: "Only should fix" }),
      findingRow({ finding_id: "n-only", severity: "nit", title: "Only nit" }),
    ];
    const { container, win, unmount } = await mountDetailView(scene({ findings: page(items) }));
    try {
      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
      });
      expect(copyButton(container)?.disabled).toBe(false);
      const doc = await openDrawer(win, container);
      await chooseOption(win, t("en", "pullRequests.fixPrompt.scopeLabel"), t("en", "pullRequests.fixPrompt.scopeMustFix"));

      const hint = doc.querySelector<HTMLElement>('[data-slot="fix-prompt-empty"]');
      expect(hint?.textContent).toBe(t("en", "pullRequests.fixPrompt.emptyScope"));

      const copy = drawerCopyButton(doc);
      expect(copy).toBeDefined();
      expect(copy?.disabled).toBe(true);
      await press(win, copy);
      await flush();
      expect(written).toHaveLength(0);
      expect(feedbackNode(doc)?.getAttribute("data-outcome")).not.toBe("copied");
    } finally {
      await unmount();
    }
  });

  test("should-fix scope with no matches after full fetch shows emptyScope in drawer and never copies", async () => {
    const nitOnly = [findingRow({ finding_id: "only-nit", severity: "nit", title: "Lonely nit" })];
    const { container, win, unmount } = await mountDetailView(scene({ findings: page(nitOnly) }));
    try {
      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
      });
      const doc = await openDrawer(win, container);
      await chooseOption(win, t("en", "pullRequests.fixPrompt.scopeLabel"), t("en", "pullRequests.fixPrompt.scopeShouldFix"));
      await flush();

      const hint = doc.querySelector<HTMLElement>('[data-slot="fix-prompt-empty"]');
      expect(hint?.textContent).toBe(t("en", "pullRequests.fixPrompt.emptyScope"));
      const copy = drawerCopyButton(doc);
      expect(copy).toBeDefined();
      expect(copy?.disabled).toBe(true);
      await press(win, copy);
      await flush();
      expect(written).toHaveLength(0);
      expect(feedbackNode(doc)?.getAttribute("data-outcome")).not.toBe("copied");
      expect(doc.body.textContent ?? "").not.toContain(t("en", "pullRequests.fixPrompt.copied"));
    } finally {
      await unmount();
    }
  });
});
