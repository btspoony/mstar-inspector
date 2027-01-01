import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import { PullRequestDetailView } from "../../src/spa/pages/PullRequestDetail";
import type { PullRequestFinding, PullRequestReview } from "../../src/spa/pages/data";
import {
  mountDetailView,
  page,
  press,
  recordsOf,
  scene,
  type DetailScene,
} from "./pull-request-fixtures";
import { withMarkup } from "./dom";

const ZH = "zh_CN" as const;

const decisionScene = scene(
  {},
  { check_min_score: 80 },
  {
    verdict: "blocked",
    score: 86,
    confidence_pct: 58,
    confidence_tier: "low",
    calibration_status: "beta",
    caps: ["truncated_scopes"],
    round: 2,
    dimensions: {
      correctness: { score: 86, weight: 40, factors: [] },
      security_contracts: { score: null, applicable: false },
      spec_alignment: { score: 82, weight: 30 },
      verification_hygiene: { score: 78, weight: 30 },
    },
  },
);

const shipScene = scene({}, { check_min_score: 80 }, { verdict: "ship it", score: 86 });

const ROUND_REVIEWS: PullRequestReview[] = Array.from({ length: 12 }, (_, index) => ({
  verdict: index === 11 ? "blocked" : "needs fixes",
  model: "kimi-for-coding",
  provider: "openrouter",
  reviewed_at: `2026-11-${String(index + 1).padStart(2, "0")} 08:00:00`,
  head_sha: "aaa111bbb222",
  round: index + 1,
  duration_ms: 65_000,
  severity_counts: {},
}));

const MATRIX_FINDINGS: PullRequestFinding[] = [
  {
    finding_id: "matrix-open",
    severity: "must-fix",
    title: "Open blocker",
    file_path: "src/a.ts",
    line: 1,
    body: "Still open after twelve rounds.",
    review_round: 1,
    state: "open",
    last_seen_round: 12,
  },
  {
    finding_id: "matrix-resolved",
    severity: "should-fix",
    title: "Resolved finding",
    file_path: "src/b.ts",
    line: 2,
    body: "Addressed in an earlier round.",
    review_round: 2,
    state: "addressed",
    last_seen_round: 10,
  },
];

const matrixScene = scene(
  { reviews: page(ROUND_REVIEWS), findings: page(MATRIX_FINDINGS) },
  {},
  { round: 12 },
);

const openMustFix: PullRequestFinding = {
  finding_id: "flow-open-must",
  severity: "must-fix",
  title: "Use a parameterized query",
  file_path: "src/db.ts",
  line: 42,
  body: "String interpolation reaches the SQL engine.",
  review_round: 1,
  state: "open",
};

const openShouldFix: PullRequestFinding = {
  finding_id: "flow-open-should",
  severity: "should-fix",
  title: "Session cookie lacks HttpOnly",
  file_path: "src/auth/session.ts",
  line: 88,
  body: "The refresh cookie is set with secure only.",
  review_round: 2,
  state: "open",
};

const resolvedFinding: PullRequestFinding = {
  finding_id: "flow-resolved",
  severity: "should-fix",
  title: "Cookie flag already fixed",
  file_path: "src/auth/cookie.ts",
  line: 12,
  body: "Cookie now sets HttpOnly.",
  resolution_summary: "Updated the cookie attributes.",
  review_round: 1,
  state: "addressed",
  last_seen_round: 10,
};

const findingsScene = scene({
  findings: page([openMustFix, openShouldFix, resolvedFinding]),
});

function renderDetail(value: DetailScene): string {
  return renderToStaticMarkup(
    createElement(PullRequestDetailView, {
      locale: ZH,
      detail: value.detail,
      records: recordsOf(value.pages),
      onEnsureSection: () => {},
      onLoadPage: () => {},
    }),
  );
}

function hasVisibleText(root: Element, text: string): boolean {
  return [...root.querySelectorAll("*")].some(
    (element) =>
      (element.textContent ?? "").includes(text) &&
      element.closest("[hidden]") === null &&
      element.closest('[aria-expanded="false"]') === null,
  );
}

function findingRowByTitle(root: Element, title: string): Element | null {
  const leaf = [...root.querySelectorAll("*")].find(
    (element) => element.children.length === 0 && (element.textContent ?? "").trim() === title,
  );
  return leaf?.closest('[data-slot="finding"], li') ?? null;
}

function isInCollapsedGroup(rowElement: Element, root: Element): boolean {
  const details = rowElement.closest("details");
  if (details !== null) return !details.hasAttribute("open");
  for (let node: Element | null = rowElement; node !== null && node !== root; node = node.parentElement) {
    if (node.getAttribute("aria-expanded") === "false") return true;
    if (node.querySelector(':scope > button[aria-expanded="false"]') !== null) return true;
  }
  return false;
}

async function waitFor(predicate: () => boolean, ticks = 40): Promise<void> {
  for (let index = 0; index < ticks && !predicate(); index += 1) {
    await act(async () => {
      await Bun.sleep(2);
    });
  }
}

describe("workspace review detail contract: DecisionBrief and P6 override", () => {
  test("DecisionBrief shows verdict, score, gate authority, visible trust strip and copy action", async () => {
    const markup = renderDetail(decisionScene);
    await withMarkup(markup, (container) => {
      const brief = container.querySelector('[data-slot="decision-brief"]');
      expect(brief).not.toBeNull();
      const text = brief?.textContent ?? "";
      for (const expected of [
        "阻断",
        "86",
        "门禁以 GitHub Check 为准",
        "置信度",
        "校准状态",
        "充分度封顶",
        "复制修复提示",
      ]) {
        expect(text).toContain(expected);
      }
      for (const trust of ["置信度", "校准状态", "充分度封顶"]) {
        expect(hasVisibleText(brief!, trust)).toBe(true);
      }
    });
  });

  test("P6 override is notched, states GitHub Check authority and never claims 通过门禁", async () => {
    const markup = renderDetail(decisionScene);
    await withMarkup(markup, (container) => {
      const p6 = container.querySelector('[data-slot="p6-override"]');
      expect(p6).not.toBeNull();
      expect(p6!.classList.contains("orbit-ticket-notch")).toBe(true);
      expect(p6!.getAttribute("style") ?? "").toMatch(/--ticket-notch-left\s*:\s*40px/);
      expect(p6!.textContent ?? "").toContain("门禁以 GitHub Check 为准");
      expect(markup).not.toContain("通过门禁");
    });
  });

  test("P6 override is absent when a passing verdict sits above the gate", async () => {
    const markup = renderDetail(shipScene);
    await withMarkup(markup, (container) => {
      expect(container.querySelector('[data-slot="p6-override"]')).toBeNull();
    });
  });
});

describe("workspace review detail contract: ScoreEvidenceStrip", () => {
  test("ScoreEvidenceStrip is collapsed by default", async () => {
    const markup = renderDetail(decisionScene);
    await withMarkup(markup, (container) => {
      const strip = container.querySelector('[data-slot="score-evidence-strip"]');
      expect(strip).not.toBeNull();
      const toggle = strip!.querySelector("button[aria-expanded]");
      expect(toggle).not.toBeNull();
      expect(toggle!.getAttribute("aria-expanded")).toBe("false");
    });
  });

  test("expanding renders one active row with --dc, a <=700px 2x2 class and a quiet N/A line", async () => {
    const mounted = await mountDetailView(decisionScene, undefined, {
      detailProps: { locale: ZH },
    });
    try {
      const strip = mounted.container.querySelector('[data-slot="score-evidence-strip"]');
      expect(strip).not.toBeNull();
      const toggle = strip!.querySelector("button[aria-expanded]");
      expect(toggle).not.toBeNull();
      expect(toggle!.getAttribute("aria-expanded")).toBe("false");

      await press(mounted.win, toggle);

      const expandedStrip = mounted.container.querySelector('[data-slot="score-evidence-strip"]');
      expect(expandedStrip).not.toBeNull();
      expect(
        expandedStrip!.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded"),
      ).toBe("true");
      const grid = expandedStrip!.querySelector('[data-slot="score-evidence-dimensions"]');
      expect(grid).not.toBeNull();
      const style = (grid!.getAttribute("style") ?? "").replace(/\s+/g, "");
      expect(style).toContain("--dc:3");
      expect(style).toContain("grid-template-columns:repeat(var(--dc),minmax(0,1fr))");
      expect(grid!.className).toContain("max-[700px]:grid-cols-2");
      expect(grid!.querySelector('[data-dimension="security_contracts"]')).toBeNull();
      expect(grid!.textContent ?? "").not.toContain("安全与契约");
      expect(expandedStrip!.textContent ?? "").toContain("不适用");
      expect(expandedStrip!.textContent ?? "").toContain("安全与契约");
    } finally {
      await mounted.unmount();
    }
  });
});

describe("workspace review detail contract: RoundConvergenceMatrix", () => {
  test("renders twelve rounds and the resolved fraction from reviews and findings", async () => {
    const markup = renderDetail(matrixScene);
    await withMarkup(markup, (container) => {
      const matrix = container.querySelector('[data-slot="round-convergence-matrix"]');
      expect(matrix).not.toBeNull();
      const text = (matrix!.textContent ?? "").replace(/\s+/g, " ");
      for (let round = 1; round <= 12; round += 1) {
        expect(text).toContain(`R${round}`);
      }
      expect(text).toContain("已解决");
      expect(text).toMatch(/已解决\D*1\s*\/\s*2/);
    });
  });
});

describe("workspace review detail contract: findings flow", () => {
  test("open findings are unchecked, resolved findings are collapsed with no checkbox and legend shows counts", async () => {
    const markup = renderDetail(findingsScene);
    await withMarkup(markup, (container) => {
      for (const title of [openMustFix.title, openShouldFix.title]) {
        const rowElement = findingRowByTitle(container, title);
        expect(rowElement).not.toBeNull();
        const checkbox = rowElement!.querySelector<HTMLInputElement>('input[type="checkbox"]');
        expect(checkbox).not.toBeNull();
        expect(checkbox!.checked).toBe(false);
      }

      const resolvedRow = findingRowByTitle(container, resolvedFinding.title);
      expect(resolvedRow).not.toBeNull();
      expect(resolvedRow!.querySelector('input[type="checkbox"]')).toBeNull();
      expect(isInCollapsedGroup(resolvedRow!, container)).toBe(true);

      const text = (container.textContent ?? "").replace(/\s+/g, " ");
      expect(text).toMatch(/2\s*未解决/);
      expect(text).toMatch(/2\s*本页可修/);
      expect(text).toMatch(/1\s*本页已解决/);
    });
  });

  test("handoff with zero selected findings auto-selects every open finding", async () => {
    const openCount = [openMustFix, openShouldFix].length;
    const mounted = await mountDetailView(findingsScene, undefined, {
      detailProps: { locale: ZH },
    });
    try {
      const doc = mounted.win.document as unknown as Document;
      await waitFor(
        () =>
          mounted.container.querySelectorAll('input[type="checkbox"]').length >= openCount,
      );
      const trigger = mounted.container.querySelector('[data-slot="copy-fix-prompt"]');
      expect(trigger).not.toBeNull();
      await press(mounted.win, trigger);

      await waitFor(() => {
        const drawer = doc.querySelector('[data-slot="fix-prompt-drawer"]');
        const textarea = drawer?.querySelector<HTMLTextAreaElement>(
          '[data-slot="fix-prompt-textarea"]',
        );
        return drawer !== null && (textarea?.value ?? "").length > 0;
      });

      const drawer = doc.querySelector('[data-slot="fix-prompt-drawer"]');
      expect(drawer).not.toBeNull();
      expect(drawer!.textContent ?? "").toContain(
        t(ZH, "pullRequests.fixPrompt.drawerTitleCount", { count: openCount }),
      );
    } finally {
      await mounted.unmount();
    }
  });
});
