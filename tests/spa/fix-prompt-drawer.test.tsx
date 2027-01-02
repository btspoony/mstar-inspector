import { describe, expect, test } from "bun:test";
import { act, createElement, useState } from "react";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import { FixPromptDrawer } from "../../src/spa/components/FixPromptDrawer";
import type { PullRequestFinding } from "../../src/spa/pages/data";
import { buildPrFixPrompt, findingSelectKey } from "../../src/spa/pages/pr-fix-prompt";
import { PullRequestDetailView } from "../../src/spa/pages/PullRequestDetail";
import {
  jsonResponse,
  mountView,
  press,
  recordsOf,
  scene,
} from "./pull-request-fixtures";

const PR = { owner: "acme", repo: "web", number: 133, headSha: "abc1234567890" };

const docOf = (win: Window): Document => win.document as unknown as Document;

function findingRow(
  over: Partial<PullRequestFinding> & Pick<PullRequestFinding, "finding_id" | "severity">,
): PullRequestFinding {
  return {
    title: `Finding ${over.finding_id}`,
    file_path: "src/a.ts",
    line: 12,
    body: "Actionable body detail.",
    review_round: 1,
    ...over,
  };
}

const MIXED: PullRequestFinding[] = [
  findingRow({ finding_id: "f-m1", severity: "must-fix", title: "Must fix query" }),
  findingRow({ finding_id: "f-s1", severity: "should-fix", title: "Should fix cookie" }),
  findingRow({ finding_id: "f-may", severity: "may-fix", title: "May fix naming" }),
  findingRow({ finding_id: "f-n1", severity: "nit", title: "Nit wording" }),
];

const drawerOf = (win: Window) =>
  docOf(win).querySelector<HTMLElement>('[data-slot="fix-prompt-drawer"]');
const textareaOf = (win: Window) =>
  docOf(win).querySelector<HTMLTextAreaElement>('[data-slot="fix-prompt-textarea"]');
const feedbackOf = (win: Window) =>
  docOf(win).querySelector<HTMLElement>('[data-slot="fix-prompt-feedback"]');
const emptyOf = (win: Window) =>
  docOf(win).querySelector<HTMLElement>('[data-slot="fix-prompt-empty"]');

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === text,
  );
}

const copyPromptButton = (win: Window) =>
  buttonByText(drawerOf(win) ?? docOf(win), t("en", "pullRequests.fixPrompt.copyAction"));
const selectAllButton = (win: Window) =>
  buttonByText(drawerOf(win) ?? docOf(win), t("en", "pullRequests.fixPrompt.selectAllAction"));

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await act(async () => {});
}

function findingsFetch(
  items: PullRequestFinding[],
  urls: URL[],
  total = items.length,
): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    urls.push(url);
    const offset = Number(url.searchParams.get("offset") ?? "0");
    const limit = Number(url.searchParams.get("limit") ?? "50");
    return jsonResponse({
      items: items.slice(offset, offset + limit),
      total,
      limit,
    });
  }) as typeof fetch;
}

async function chooseOption(win: Window, label: string, optionText: string): Promise<void> {
  const group = docOf(win).querySelector(`[role="group"][aria-label="${label}"]`);
  expect(group, `seg group ${label} rendered`).not.toBeNull();
  const option = [...(group?.querySelectorAll("button") ?? [])].find(
    (button) => button.textContent?.trim() === optionText,
  );
  expect(option, `seg option ${optionText} rendered`).toBeDefined();
  await press(win, option);
  await flush();
}

function mountDrawer(
  handler: (input: RequestInfo | URL) => Promise<Response>,
  scopeValue = { kind: "target" as const, targetId: "1" },
) {
  return mountView(
    createElement(FixPromptDrawer, {
      open: true,
      onOpenChange: () => {},
      locale: "en",
      pr: { owner: PR.owner, repo: PR.repo, number: PR.number, headSha: PR.headSha },
      scope: scopeValue,
    }),
    { fetch: handler as typeof fetch },
  );
}

describe("FixPromptDrawer contract", () => {
  test("clicking copy-fix-prompt opens the drawer with zero clipboard writes and previews all-scope markdown", async () => {
    const written: string[] = [];
    const urls: URL[] = [];
    const s = scene();
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.endsWith("/findings")) return findingsFetch(s.pages.findings.items, urls)(input);
      return jsonResponse({});
    }) as typeof fetch;

    const mounted = await mountView(
      createElement(PullRequestDetailView, {
        locale: "en",
        detail: s.detail,
        scope: { kind: "target", targetId: "1" },
        records: recordsOf(s.pages),
        onEnsureSection: () => {},
        onLoadPage: () => {},
      }),
      { fetch: fetchImpl },
    );
    try {
      Object.defineProperty(mounted.win.navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: (text: string) => (written.push(text), Promise.resolve()),
        },
      });
      expect(drawerOf(mounted.win)).toBeNull();
      const trigger = mounted.container.querySelector('[data-slot="copy-fix-prompt"]');
      expect(trigger).not.toBeNull();
      await press(mounted.win, trigger);
      await flush();

      expect(drawerOf(mounted.win)).not.toBeNull();
      expect(written).toHaveLength(0);
      const textarea = textareaOf(mounted.win);
      expect(textarea).not.toBeNull();
      expect(textarea?.readOnly).toBe(true);
      const expected = buildPrFixPrompt({
        pr: {
          owner: s.detail.pull_request.owner,
          repo: s.detail.pull_request.repo,
          number: s.detail.pull_request.number,
          headSha: s.detail.pull_request.head_sha,
        },
        findings: s.pages.findings.items,
        scope: "all",
        includeNit: true,
        format: "markdown",
      });
      expect(textarea?.value).toBe(expected ?? "");
      expect(textarea?.value).toContain(s.pages.findings.items[0]!.title);
      expect(textarea?.value).toContain(s.pages.findings.items[2]!.title);
      expect(urls.length).toBeGreaterThan(0);
      for (const url of urls) {
        expect(url.searchParams.get("limit")).toBe("50");
        expect(url.searchParams.has("severity")).toBe(false);
      }
    } finally {
      await mounted.unmount();
    }
  });

  test("paginates unfiltered findings with offset 0/50 and limit=50 across pages", async () => {
    const items = Array.from({ length: 60 }, (_, i) =>
      findingRow({
        finding_id: `f-${i}`,
        severity: i < 10 ? "must-fix" : "should-fix",
        title: `Paged finding ${i}`,
      }),
    );
    const urls: URL[] = [];
    const { win, unmount } = await mountDrawer(async (input) =>
      findingsFetch(items, urls)(input),
    );
    try {
      await flush();
      expect(urls.map((url) => url.searchParams.get("offset"))).toEqual(["0", "50"]);
      for (const url of urls) {
        expect(url.searchParams.get("limit")).toBe("50");
        expect(url.searchParams.has("severity")).toBe(false);
      }
      const expected = buildPrFixPrompt({
        pr: { owner: PR.owner, repo: PR.repo, number: PR.number, headSha: PR.headSha },
        findings: items,
        scope: "all",
        format: "markdown",
      });
      expect(textareaOf(win)?.value).toBe(expected ?? "");
      expect(textareaOf(win)?.value).toContain("Paged finding 55");
    } finally {
      await unmount();
    }
  });

  test("scope and format selectors rebuild the read-only preview", async () => {
    const urls: URL[] = [];
    const { win, unmount } = await mountDrawer(async (input) =>
      findingsFetch(MIXED, urls)(input),
    );
    try {
      const scopeLabel = t("en", "pullRequests.fixPrompt.scopeLabel");
      const formatLabel = t("en", "pullRequests.fixPrompt.formatLabel");
      expect(drawerOf(win)?.querySelector('[role="combobox"]')).toBeNull();
      await chooseOption(
        win,
        scopeLabel,
        t("en", "pullRequests.fixPrompt.scopeMustFix"),
      );
      await chooseOption(
        win,
        formatLabel,
        t("en", "pullRequests.fixPrompt.formatJson"),
      );

      const expectedJson = buildPrFixPrompt({
        pr: { owner: PR.owner, repo: PR.repo, number: PR.number, headSha: PR.headSha },
        findings: MIXED,
        scope: "must-fix",
        format: "json",
      });
      expect(textareaOf(win)?.value).toBe(expectedJson ?? "");
      const parsed = JSON.parse(textareaOf(win)?.value ?? "{}") as {
        findings: Array<{ title: string }>;
      };
      expect(parsed.findings.map((row) => row.title)).toEqual(["Must fix query"]);

      await chooseOption(
        win,
        scopeLabel,
        t("en", "pullRequests.fixPrompt.scopeShouldFix"),
      );
      await chooseOption(
        win,
        formatLabel,
        t("en", "pullRequests.fixPrompt.formatChecklist"),
      );
      const expectedChecklist = buildPrFixPrompt({
        pr: { owner: PR.owner, repo: PR.repo, number: PR.number, headSha: PR.headSha },
        findings: MIXED,
        scope: "should-fix",
        format: "checklist",
      });
      expect(textareaOf(win)?.value).toBe(expectedChecklist ?? "");
      expect(textareaOf(win)?.value).toContain("Should fix cookie");
      expect(textareaOf(win)?.value).not.toContain("May fix naming");
      // Findings were loaded once on open, not re-fetched per selector change.
      expect(urls).toHaveLength(1);
    } finally {
      await unmount();
    }
  });

  test("select-all focuses and selects the textarea and shows selected feedback", async () => {
    const urls: URL[] = [];
    const { win, unmount } = await mountDrawer(async (input) =>
      findingsFetch(MIXED, urls)(input),
    );
    try {
      await flush();
      expect(selectAllButton(win)?.disabled).toBe(false);
      await press(win, selectAllButton(win));
      const textarea = textareaOf(win);
      expect(textarea).toBeDefined();
      expect(textarea?.selectionStart).toBe(0);
      expect(textarea?.selectionEnd).toBe(textarea?.value.length ?? 0);
      expect(textarea?.selectionEnd ?? 0).toBeGreaterThan(0);
      expect((win.document.activeElement as unknown) === textarea).toBe(true);
      const feedback = feedbackOf(win);
      expect(feedback?.getAttribute("role")).toBe("status");
      expect(feedback?.getAttribute("aria-live")).toBe("polite");
      expect(feedback?.getAttribute("data-outcome")).toBe("selected");
      expect(feedback?.textContent).toBe(t("en", "pullRequests.fixPrompt.selectAllHint"));
    } finally {
      await unmount();
    }
  });

  test("copy success writes the prompt and shows copied feedback", async () => {
    const urls: URL[] = [];
    const { win, unmount } = await mountDrawer(async (input) =>
      findingsFetch(MIXED, urls)(input),
    );
    try {
      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
      });
      await press(win, copyPromptButton(win));
      await flush();

      expect(written).toHaveLength(1);
      expect(written[0]).toBe(textareaOf(win)?.value ?? "");
      const feedback = feedbackOf(win);
      expect(feedback?.getAttribute("data-outcome")).toBe("copied");
      expect(feedback?.textContent).toBe(t("en", "pullRequests.fixPrompt.copied"));
    } finally {
      await unmount();
    }
  });

  test("clipboard missing, rejecting, or throwing selects the text and shows failed fallback, never copied", async () => {
    for (const clipboard of [
      undefined,
      { writeText: () => Promise.reject(new Error("denied")) },
      {
        writeText: () => {
          throw new Error("sync failure");
        },
      },
    ]) {
      const urls: URL[] = [];
      const { win, unmount } = await mountDrawer(async (input) =>
        findingsFetch(MIXED, urls)(input),
      );
      try {
        Object.defineProperty(win.navigator, "clipboard", {
          configurable: true,
          value: clipboard,
        });
        await press(win, copyPromptButton(win));
        await flush();

        const textarea = textareaOf(win);
        expect(textarea?.selectionStart).toBe(0);
        expect(textarea?.selectionEnd).toBe(textarea?.value.length ?? -1);
        const feedback = feedbackOf(win);
        expect(feedback?.getAttribute("data-outcome")).toBe("failed");
        expect(feedback?.textContent).toContain(
          t("en", "pullRequests.fixPrompt.selectFallback"),
        );
        expect(docOf(win).body.textContent ?? "").not.toContain(
          t("en", "pullRequests.fixPrompt.copied"),
        );
      } finally {
        await unmount();
      }
    }
  });

  test("empty scope renders emptyScope hint and never writes the clipboard", async () => {
    const urls: URL[] = [];
    const { win, unmount } = await mountDrawer(async (input) =>
      findingsFetch(MIXED, urls)(input),
    );
    try {
      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
      });
      expect(emptyOf(win)).toBeNull();

      const onlyShould: PullRequestFinding[] = [
        findingRow({ finding_id: "only-s", severity: "should-fix", title: "Only should" }),
      ];
      const secondUrls: URL[] = [];
      const onlyShouldMount = await mountDrawer(async (input) =>
        findingsFetch(onlyShould, secondUrls)(input),
      );
      try {
        Object.defineProperty(onlyShouldMount.win.navigator, "clipboard", {
          configurable: true,
          value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
        });
        await chooseOption(
          onlyShouldMount.win,
          t("en", "pullRequests.fixPrompt.scopeLabel"),
          t("en", "pullRequests.fixPrompt.scopeMustFix"),
        );
        const empty = emptyOf(onlyShouldMount.win);
        expect(empty?.textContent).toBe(t("en", "pullRequests.fixPrompt.emptyScope"));
        const copyBtn = copyPromptButton(onlyShouldMount.win);
        expect(copyBtn).toBeDefined();
        expect(copyBtn?.disabled).toBe(true);
        const selectBtn = selectAllButton(onlyShouldMount.win);
        expect(selectBtn).toBeDefined();
        expect(selectBtn?.disabled).toBe(true);
        await press(onlyShouldMount.win, copyBtn);
        await press(onlyShouldMount.win, selectBtn);
        await flush();
        expect(written).toHaveLength(0);
        expect(feedbackOf(onlyShouldMount.win)).toBeNull();
        expect(feedbackOf(onlyShouldMount.win)?.getAttribute("data-outcome")).not.toBe("copied");
        expect(docOf(onlyShouldMount.win).body.textContent ?? "").not.toContain(
          t("en", "pullRequests.fixPrompt.copied"),
        );
      } finally {
        await onlyShouldMount.unmount();
      }
    } finally {
      await unmount();
    }
  });

  test("load failure shows loadFailed with retry and writes nothing until retry succeeds", async () => {
    let attempts = 0;
    const urls: URL[] = [];
    const { win, unmount } = await mountDrawer(async (input) => {
      attempts += 1;
      urls.push(new URL(String(input), "http://localhost"));
      if (attempts === 1) return jsonResponse({ error: "boom" }, 500);
      const offset = Number(
        urls[urls.length - 1]!.searchParams.get("offset") ?? "0",
      );
      return jsonResponse({
        items: MIXED.slice(offset, offset + 50),
        total: MIXED.length,
        limit: 50,
      });
    });
    try {
      const written: string[] = [];
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
      });
      expect(drawerOf(win)?.textContent ?? "").toContain(
        t("en", "pullRequests.fixPrompt.loadFailed"),
      );
      expect(written).toHaveLength(0);
      expect(selectAllButton(win)?.disabled).toBe(true);
      await press(win, selectAllButton(win));
      expect(feedbackOf(win)).toBeNull();

      const retry = buttonByText(drawerOf(win)!, t("en", "common.retry"));
      expect(retry).toBeDefined();
      await press(win, retry);
      await flush();

      expect(attempts).toBeGreaterThanOrEqual(2);
      expect(drawerOf(win)?.textContent ?? "").not.toContain(
        t("en", "pullRequests.fixPrompt.loadFailed"),
      );
      expect(textareaOf(win)?.value).toContain("Must fix query");
      expect(selectAllButton(win)?.disabled).toBe(false);
      expect(written).toHaveLength(0);
    } finally {
      await unmount();
    }
  });

  test("selectedFindings drives the prompt from the selected set with scope/format selectors and zero fetches", async () => {
    const urls: URL[] = [];
    const chosen = [MIXED[1]!, MIXED[0]!]; // should-fix + must-fix, no may-fix
    const { win, unmount } = await mountView(
      createElement(FixPromptDrawer, {
        open: true,
        onOpenChange: () => {},
        locale: "en",
        pr: { owner: PR.owner, repo: PR.repo, number: PR.number, headSha: PR.headSha },
        selectedFindings: chosen,
      }),
      { fetch: findingsFetch(MIXED, urls) },
    );
    try {
      await flush();
      expect(urls).toHaveLength(0);
      const promptFor = (scope: "all" | "must-fix" | "should-fix", format: "markdown" | "checklist" | "json") =>
        buildPrFixPrompt({
          pr: { owner: PR.owner, repo: PR.repo, number: PR.number, headSha: PR.headSha },
          findings: chosen,
          scope,
          includeNit: scope === "all",
          format,
        }) ?? "";
      expect(textareaOf(win)?.value).toBe(promptFor("all", "markdown"));
      expect(textareaOf(win)?.value).toContain("Must fix query");
      expect(textareaOf(win)?.value).toContain("Should fix cookie");
      expect(textareaOf(win)?.value).not.toContain("May fix naming");

      await chooseOption(win, t("en", "pullRequests.fixPrompt.formatLabel"), t("en", "pullRequests.fixPrompt.formatJson"));
      expect(textareaOf(win)?.value).toBe(promptFor("all", "json"));
      expect(urls).toHaveLength(0);

      // Scope selector filters WITHIN the selected set (may-fix was never selected).
      const partial = [MIXED[2]!, MIXED[1]!]; // may-fix + should-fix
      const second = await mountView(
        createElement(FixPromptDrawer, {
          open: true,
          onOpenChange: () => {},
          locale: "en",
          pr: { owner: PR.owner, repo: PR.repo, number: PR.number, headSha: PR.headSha },
          selectedFindings: partial,
        }),
        { fetch: findingsFetch(MIXED, urls) },
      );
      try {
        await flush();
        await chooseOption(second.win, t("en", "pullRequests.fixPrompt.scopeLabel"), t("en", "pullRequests.fixPrompt.scopeMustFix"));
        expect(emptyOf(second.win)?.textContent).toBe(t("en", "pullRequests.fixPrompt.emptyScope"));
        expect(textareaOf(second.win)?.value).toBe("");
        expect(copyPromptButton(second.win)?.disabled).toBe(true);
        expect(selectAllButton(second.win)?.disabled).toBe(true);

        await chooseOption(second.win, t("en", "pullRequests.fixPrompt.scopeLabel"), t("en", "pullRequests.fixPrompt.scopeShouldFix"));
        expect(emptyOf(second.win)).toBeNull();
        expect(textareaOf(second.win)?.value).toContain("Should fix cookie");
        expect(textareaOf(second.win)?.value).not.toContain("May fix naming");
      } finally {
        await second.unmount();
      }
    } finally {
      await unmount();
    }
  });

  test("selectedFindings scope=all includes selected nit items so prompt count matches Copy Fix Prompt (N)", async () => {
    const chosen = [MIXED[0]!, MIXED[3]!]; // must-fix + nit
    const { win, unmount } = await mountView(
      createElement(FixPromptDrawer, {
        open: true,
        onOpenChange: () => {},
        locale: "en",
        pr: { owner: PR.owner, repo: PR.repo, number: PR.number, headSha: PR.headSha },
        selectedFindings: chosen,
      }),
      { fetch: findingsFetch(MIXED, []) },
    );
    try {
      await flush();
      const text = textareaOf(win)?.value ?? "";
      expect(emptyOf(win)).toBeNull();
      expect(text).toContain("Must fix query");
      expect(text).toContain("Nit wording");
      expect(text).not.toContain("Should fix cookie");

      await chooseOption(win, t("en", "pullRequests.fixPrompt.scopeLabel"), t("en", "pullRequests.fixPrompt.scopeShouldFix"));
      const narrowed = textareaOf(win)?.value ?? "";
      expect(narrowed).toContain("Must fix query");
      expect(narrowed).not.toContain("Nit wording");
    } finally {
      await unmount();
    }
  });

  test("selectionOverrides fetches all pages and selects only override-true open findings", async () => {
    const items = Array.from({ length: 60 }, (_, i) =>
      findingRow({
        finding_id: i === 56 ? "" : `f-${i}`,
        severity: i === 58 ? "nit" : "must-fix",
        title: `Override finding ${String(i).padStart(2, "0")}`,
        ...(i === 59 ? { state: "addressed" as const } : {}),
      }),
    );
    const overrideSelected = items.filter((_, index) => index === 0 || index === 2 || index === 58);
    const selectionOverrides = Object.fromEntries(
      [...overrideSelected, items[59]!].map((finding) => [findingSelectKey(finding), true]),
    );
    const urls: URL[] = [];
    const { win, unmount } = await mountView(
      createElement(FixPromptDrawer, {
        open: true,
        onOpenChange: () => {},
        locale: "en",
        pr: { owner: PR.owner, repo: PR.repo, number: PR.number, headSha: PR.headSha },
        selectedFindings: [],
        selectionOverrides,
      }),
      { fetch: findingsFetch(items, urls) },
    );
    try {
      await flush();
      expect(urls.map((url) => url.searchParams.get("offset"))).toEqual(["0", "50"]);
      for (const url of urls) {
        expect(url.searchParams.get("limit")).toBe("50");
        expect(url.searchParams.has("severity")).toBe(false);
      }
      const expected = buildPrFixPrompt({
        pr: { owner: PR.owner, repo: PR.repo, number: PR.number, headSha: PR.headSha },
        findings: overrideSelected,
        scope: "all",
        includeNit: true,
        format: "markdown",
      });
      expect(textareaOf(win)?.value).toBe(expected ?? "");
      expect(textareaOf(win)?.value).toContain(items[0]!.title);
      expect(textareaOf(win)?.value).toContain(items[2]!.title);
      expect(textareaOf(win)?.value).toContain(items[58]!.title);
      expect(textareaOf(win)?.value).not.toContain("Override finding 01");
      expect(textareaOf(win)?.value).not.toContain("Override finding 59");
    } finally {
      await unmount();
    }
  });

  test("empty selectedFindings renders emptyScope safely without fetching or copying", async () => {
    const urls: URL[] = [];
    const { win, unmount } = await mountView(
      createElement(FixPromptDrawer, {
        open: true,
        onOpenChange: () => {},
        locale: "en",
        pr: { owner: PR.owner, repo: PR.repo, number: PR.number, headSha: PR.headSha },
        selectedFindings: [],
      }),
      { fetch: findingsFetch(MIXED, urls) },
    );
    try {
      await flush();
      expect(urls).toHaveLength(0);
      expect(emptyOf(win)?.textContent).toBe(t("en", "pullRequests.fixPrompt.emptyScope"));
      expect(textareaOf(win)?.value).toBe("");
      expect(copyPromptButton(win)?.disabled).toBe(true);
      expect(selectAllButton(win)?.disabled).toBe(true);
    } finally {
      await unmount();
    }
  });

  test("p1 seg layout shows selected count, Cursor/Codex/JSON formats, surface-shell and Close/Copy footer", async () => {
    const openedWith: boolean[] = [];
    const chosen = [
      findingRow({ finding_id: "a", severity: "must-fix", fix: "Apply `atomicWrite()` first." }),
      findingRow({ finding_id: "b", severity: "should-fix" }),
    ];
    const { win, unmount } = await mountView(
      createElement(FixPromptDrawer, {
        open: true,
        onOpenChange: (next) => openedWith.push(next),
        locale: "en",
        pr: { owner: PR.owner, repo: PR.repo, number: PR.number, headSha: PR.headSha },
        selectedFindings: chosen,
      }),
      { fetch: findingsFetch(MIXED, []) },
    );
    try {
      await flush();
      const drawer = drawerOf(win)!;
      expect(drawer.className).toContain("bg-(--surface-shell)");
      expect(drawer.className).toContain("sm:max-w-md");
      expect(drawer.querySelector('[data-slot="sheet-title"]')?.textContent).toBe("Copy Fix Prompt (2)");
      const formatSeg = drawer.querySelector('[data-slot="fix-prompt-format-seg"]')!;
      expect([...formatSeg.querySelectorAll("button")].slice(0, 4).map((b) => b.textContent)).toEqual([
        "Markdown",
        "Cursor",
        "Codex",
        "JSON",
      ]);
      expect(drawer.querySelectorAll('[data-slot="fix-prompt-scope-seg"] button')).toHaveLength(3);

      await press(win, formatSeg.querySelector('button[data-value="cursor"]'));
      await flush();
      expect(textareaOf(win)?.value).toContain("@web Fix acme/web#133");
      expect(textareaOf(win)?.value).toContain("Fix: Apply `atomicWrite()` first.");

      await press(win, formatSeg.querySelector('button[data-value="codex"]'));
      await flush();
      expect(textareaOf(win)?.value).toContain("Patch acme/web#133");

      const footerButtons = [...drawer.querySelectorAll('[data-slot="sheet-footer"] button')];
      const copyBtn = footerButtons.find((b) => b.textContent?.trim() === t("en", "pullRequests.fixPrompt.copyAction"))!;
      expect(copyBtn.querySelector("svg")).not.toBeNull();
      const closeBtn = footerButtons.find((b) => b.textContent?.trim() === "Close")!;
      await press(win, closeBtn);
      expect(openedWith).toEqual([false]);
    } finally {
      await unmount();
    }
  });

  test("closing while the first page is pending stops issuing remaining page requests and keeps Select all disabled", async () => {
    const items = Array.from({ length: 120 }, (_, i) =>
      findingRow({ finding_id: `pending-${i}`, severity: "must-fix" }),
    );
    const urls: URL[] = [];
    const firstPage = Promise.withResolvers<Response>();
    const handler = (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(String(input), "http://localhost");
      urls.push(url);
      if (urls.length === 1) return firstPage.promise;
      const offset = Number(url.searchParams.get("offset") ?? "0");
      return Promise.resolve(
        jsonResponse({ items: items.slice(offset, offset + 50), total: items.length, limit: 50 }),
      );
    };

    function CloseHarness() {
      const [open, setOpen] = useState(true);
      return createElement(FixPromptDrawer, {
        open,
        onOpenChange: setOpen,
        locale: "en",
        pr: { owner: PR.owner, repo: PR.repo, number: PR.number, headSha: PR.headSha },
        scope: { kind: "target" as const, targetId: "1" },
      });
    }

    const { win, unmount } = await mountView(createElement(CloseHarness), {
      fetch: handler as typeof fetch,
    });
    try {
      await flush();
      expect(urls).toHaveLength(1);
      expect(urls[0]?.searchParams.get("offset")).toBe("0");
      expect(selectAllButton(win)?.disabled).toBe(true);
      await press(win, selectAllButton(win));
      expect(feedbackOf(win)).toBeNull();

      const closeButton = [...docOf(win).querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === "Close",
      );
      expect(closeButton).toBeDefined();
      await press(win, closeButton);
      await flush();
      expect(drawerOf(win)?.getAttribute("data-state") ?? "closed").not.toBe("open");

      firstPage.resolve(
        jsonResponse({ items: items.slice(0, 50), total: items.length, limit: 50 }),
      );
      await flush();

      expect(urls.map((url) => url.searchParams.get("offset"))).toEqual(["0"]);
    } finally {
      firstPage.resolve(jsonResponse({ items: [], total: 0, limit: 50 }));
      await unmount();
    }
  });
});
