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
  test("hidden when findings have not loaded, are empty, or hold only nits", async () => {
    const nitOnly = [findingRow({ finding_id: "n1", severity: "nit" })];
    const nitsMounted = await mountDetailView(scene({ findings: page(nitOnly) }));
    try {
      expect(copyButton(nitsMounted.container)).toBeNull();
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
      expect(copyButton(loadingMounted.container)).toBeNull();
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
});
