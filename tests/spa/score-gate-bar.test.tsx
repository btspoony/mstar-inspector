import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import { ScoreGateBar } from "../../src/spa/components/ScoreGateBar";
import {
  parsePullRequestDetail,
  parsePullRequestFinding,
  parseRecordPage,
  type PullRequestLatestReview,
} from "../../src/spa/pages/data";
import {
  DETAIL,
  FINDINGS,
  mountDetailView,
  page,
  press,
  scene,
} from "./pull-request-fixtures";
import { withMarkup } from "./dom";

const BASE_REVIEW: PullRequestLatestReview = {
  verdict: "needs fixes",
  model: "claude-sonnet-4-5",
  provider: "Anthropic",
  reviewed_at: "2026-12-28T10:00:00Z",
  head_sha: "abc1234",
};

const DIMENSIONS_OBJECT = {
  correctness: { applicable: true, weight: 45, score: 42, factors: ["atomicity"] },
  security_contracts: { applicable: true, weight: 25, score: 48, factors: [] },
  spec_alignment: { applicable: false, weight: 15, score: null, factors: [] },
  verification_hygiene: { applicable: true, weight: 15, score: 76, factors: [] },
};

const renderBar = (review: PullRequestLatestReview | null, locale: "en" | "zh_CN" = "en") =>
  renderToStaticMarkup(createElement(ScoreGateBar, { locale, review }));

describe("ScoreGateBar (AC-5)", () => {
  test("renders score, surface-recessed track, 80 gate marker and optional confidence/dimension scorecard", async () => {
    const markup = renderBar({
      ...BASE_REVIEW,
      score: 54,
      confidence_pct: 78,
      confidence_tier: "medium",
      calibration_status: "beta",
      dimensions: DIMENSIONS_OBJECT,
    });
    await withMarkup(markup, (container) => {
      expect(container.querySelector('[data-slot="score-gate-value"]')?.textContent).toBe("54");
      expect(container.querySelector('[data-slot="verdict-summary"]')).toBeNull();
      const track = container.querySelector('[data-slot="score-gate-track"]')!;
      expect(track.className).toContain("bg-(--surface-recessed)");
      expect(track.getAttribute("aria-valuenow")).toBe("54");
      const fill = container.querySelector<HTMLElement>('[data-slot="score-gate-fill"]')!;
      expect(fill.getAttribute("style")).toMatch(/width:\s*54%/);
      const floor = container.querySelector<HTMLElement>('[data-slot="score-gate-floor"]')!;
      expect(floor.getAttribute("style")).toMatch(/left:\s*80%/);
      expect(container.querySelector('[data-slot="score-confidence"]')?.textContent).toContain("78%");
      expect(container.querySelector('[data-slot="score-calibration"]')?.textContent).toBe("Beta");
      expect(container.querySelectorAll('[data-slot="score-dimension"]')).toHaveLength(4);
      const naCard = container.querySelector('[data-dimension="spec_alignment"]')!;
      expect(naCard.textContent).toContain("Not applicable (N/A)");
      expect(container.textContent).not.toContain("R1 ↔ R2");
    });
  });

  test("preserves score 0 as non-null and localizes Chinese labels without raw verdicts", async () => {
    const markup = renderBar({ ...BASE_REVIEW, verdict: "needs fixes", score: 0 }, "zh_CN");
    await withMarkup(markup, (container) => {
      expect(container.querySelector('[data-slot="score-gate-value"]')?.textContent).toBe("0");
      expect(container.querySelector('[data-slot="score-gate-track"]')?.getAttribute("aria-valuenow")).toBe("0");
      expect(container.querySelector('[data-slot="score-gate-bar"]')?.textContent).toContain("需修复");
    });
  });

  test("out-of-range and non-finite scores never emit contradictory progressbar ARIA or >100 values", async () => {
    for (const badScore of [120, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await withMarkup(renderBar({ ...BASE_REVIEW, score: badScore }), (container) => {
        expect(container.querySelector('[data-slot="verdict-summary"]')).not.toBeNull();
        expect(container.querySelector('[data-slot="score-gate-track"]')).toBeNull();
        expect(container.querySelector('[role="progressbar"]')).toBeNull();
        expect(container.textContent).not.toContain("120");
      });
    }
    await withMarkup(renderBar({ ...BASE_REVIEW, score: 100 }), (container) => {
      const track = container.querySelector('[role="progressbar"]');
      expect(track?.getAttribute("aria-valuemin")).toBe("0");
      expect(track?.getAttribute("aria-valuemax")).toBe("100");
      expect(track?.getAttribute("aria-valuenow")).toBe("100");
      expect(container.querySelector('[data-slot="score-gate-value"]')?.textContent).toBe("100");
    });
  });

  test("hides optional confidence and scorecard cleanly when fields are absent and toggles scorecard open state", async () => {
    const noExtras = renderBar({ ...BASE_REVIEW, score: 94 });
    await withMarkup(noExtras, (container) => {
      expect(container.querySelector('[data-slot="score-gate-bar"]')).not.toBeNull();
      expect(container.querySelector('[data-slot="score-confidence"]')).toBeNull();
      expect(container.querySelector('[data-slot="score-calibration"]')).toBeNull();
      expect(container.querySelector('[data-slot="score-dimensions"]')).toBeNull();
      expect(container.querySelector('[data-slot="score-gate-bar"]')?.textContent).toContain("Above gate 80");
    });

    // Mounted toggle for the collapsible 4-dimension scorecard.
    const s = scene({}, {}, { score: 94, dimensions: DIMENSIONS_OBJECT });
    const { container, win, unmount } = await mountDetailView(s);
    try {
      const toggle = container.querySelector<HTMLButtonElement>('[data-slot="score-dimensions-toggle"]')!;
      expect(toggle).not.toBeNull();
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      const panelId = toggle.getAttribute("aria-controls")!;
      const panel = win.document.getElementById(panelId) as HTMLElement | null;
      expect(panel?.hidden).toBe(false);
      await press(win, toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect((win.document.getElementById(panelId) as HTMLElement | null)?.hidden).toBe(true);
    } finally {
      await unmount();
    }
  });

  test("renders the Dawn Brass Verdict Summary strip when score is absent or review is null", async () => {
    for (const review of [BASE_REVIEW, null]) {
      await withMarkup(renderBar(review, "zh_CN"), (container) => {
        expect(container.querySelector('[data-slot="verdict-summary"]')).not.toBeNull();
        expect(container.querySelector('[data-slot="score-gate-bar"]')).toBeNull();
        expect(container.querySelector('[data-slot="score-gate-value"]')).toBeNull();
      });
    }
    await withMarkup(renderBar(BASE_REVIEW, "zh_CN"), (container) => {
      expect(container.querySelector('[data-slot="verdict-summary"]')?.textContent).toContain("需修复");
      expect(container.querySelector('[data-slot="verdict-summary"]')?.textContent).toContain("claude-sonnet-4-5");
    });
  });
});

describe("PR detail optional Scoring V2 field parsing (AC-5)", () => {
  const wireDetail = (latest: Record<string, unknown>) => ({
    ...DETAIL,
    latest_review: { ...BASE_REVIEW, ...latest },
  });

  test("parses score 0, confidence fields and JSON-string dimensions without dropping the row", () => {
    const parsed = parsePullRequestDetail(
      wireDetail({
        score: 0,
        confidence_pct: 0,
        confidence_tier: "low",
        calibration_status: "calibrated",
        dimensions: JSON.stringify(DIMENSIONS_OBJECT),
      }),
    );
    expect(parsed).not.toBeNull();
    const review = parsed!.latest_review!;
    expect(review.score).toBe(0);
    expect(review.confidence_pct).toBe(0);
    expect(review.confidence_tier).toBe("low");
    expect(review.calibration_status).toBe("calibrated");
    expect(review.dimensions?.correctness).toEqual({ score: 42, weight: 45, applicable: true });
    expect(review.dimensions?.spec_alignment).toEqual({ score: null, weight: 15, applicable: false });
  });

  test("omits absent or malformed optional fields without throwing or rejecting the row", () => {
    const cases: Array<Record<string, unknown>> = [
      { score: "88", confidence_pct: "90", confidence_tier: 7, calibration_status: { x: 1 }, dimensions: "{bad json" },
      { score: Number.NaN, confidence_pct: -1, dimensions: 42 },
      { score: Number.POSITIVE_INFINITY, confidence_pct: 101 },
      { score: -5 },
      { score: 101 },
      { dimensions: { correctness: { score: "high" }, broken: null } },
    ];
    for (const extra of cases) {
      const parsed = parsePullRequestDetail(wireDetail(extra));
      expect(parsed).not.toBeNull();
      expect(parsed!.latest_review?.verdict).toBe("needs fixes");
      expect(parsed!.latest_review?.score ?? null).toBeNull();
      expect(parsed!.latest_review?.confidence_pct ?? null).toBeNull();
      expect(parsed!.latest_review?.confidence_tier ?? null).toBeNull();
      expect(parsed!.latest_review?.calibration_status ?? null).toBeNull();
      expect(parsed!.latest_review?.dimensions ?? null).toBeNull();
    }
    const legacy = parsePullRequestDetail(wireDetail({}));
    expect(legacy?.latest_review).toEqual(BASE_REVIEW);
  });

  test("parses finding fix defensively and keeps findings without fix or malformed fix", () => {
    const raw = (fix: unknown, id: string) => ({
      ...FINDINGS[0],
      finding_id: id,
      ...(fix !== undefined ? { fix } : {}),
    });
    const parsed = parseRecordPage("findings", {
      items: [raw("Use ON CONFLICT DO NOTHING", "ok"), raw(123, "bad-type"), raw("   ", "blank"), raw(undefined, "absent")],
      total: 4,
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.items).toHaveLength(4);
    expect(parsed!.items[0]!.fix).toBe("Use ON CONFLICT DO NOTHING");
    expect(parsed!.items[1]!.fix).toBeUndefined();
    expect(parsed!.items[2]!.fix).toBeUndefined();
    expect(parsed!.items[3]!.fix).toBeUndefined();
    expect(parsePullRequestFinding(null)).toBeNull();
  });
});

describe("PR detail hero polish — R-FUNC parity (AC-5)", () => {
  test("normal mode compacts rerun into the top action bar next to Copy Fix Prompt without the giant box", async () => {
    const { container, unmount } = await mountDetailView(
      scene({}, {}, { ...DETAIL.latest_review, score: 54, confidence_pct: 78, confidence_tier: "high" }),
    );
    try {
      const bar = container.querySelector('[data-slot="pr-detail-actionbar"]')!;
      const rerun = bar.querySelector('[data-slot="pr-rerun-action"]')!;
      const copy = bar.querySelector('[data-slot="copy-fix-prompt"]')!;
      expect(rerun).not.toBeNull();
      expect(copy).not.toBeNull();
      const panel = bar.querySelector('[data-slot="pr-rerun-panel"]')!;
      expect(panel).not.toBeNull();
      expect(panel.className).not.toContain("bg-(--surface-card)");
      expect(panel.className).not.toContain("p-4");
      expect(panel.textContent).toContain(t("en", "pullRequests.rerunBillingDisclosure"));
      expect(container.querySelector('[data-slot="rerun-confirmation-banner"]')).toBeNull();
      expect(container.querySelector('[data-slot="score-gate-bar"]')).not.toBeNull();
      // Existing tabs and right-hand meta/activity rail intact.
      expect([...container.querySelectorAll('[role="tab"]')].map((el) => el.textContent?.replace(/\s+/g, " ").trim())).toHaveLength(3);
      const aside = container.querySelector("aside")!;
      expect(aside.textContent).toContain(t("en", "pullRequests.asideFacts"));
      expect(aside.textContent).toContain(t("en", "pullRequests.asideActivity"));
      expect(container.textContent).not.toContain("R1 ↔ R2");
    } finally {
      await unmount();
    }
  });

  test("?rerun=1 confirmation banner with billing disclosure, tabs, FixPromptDrawer and fix well stay real", async () => {
    const findings = FINDINGS.map((finding, index) =>
      index === 0 ? { ...finding, fix: "Use `INSERT ... ON CONFLICT DO NOTHING`." } : finding,
    );
    const s = scene({ findings: page(findings) });
    const { container, win, unmount } = await mountDetailView(s, undefined, {
      url: "http://localhost/dashboard/targets/1?tab=pull-requests&pr=acme%2Fweb%2F42&rerun=1",
      detailProps: { canManage: true },
    });
    try {
      const banner = container.querySelector('[data-slot="rerun-confirmation-banner"]');
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain(t("en", "pullRequests.rerunBillingDisclosure"));
      expect(banner?.textContent).toContain(s.detail.pull_request.head_sha);
      for (let i = 0; i < 20 && container.querySelector('[data-slot="finding"]') === null; i += 1) {
        await Bun.sleep(0);
      }

      // Finding card mono file:line badge, checkbox and expandable fix well.
      const firstCard = container.querySelector('[data-slot="finding"]')!;
      const location = firstCard.querySelector('[data-slot="finding-location"]')!;
      expect(location.textContent).toBe("src/db.ts:42");
      expect(location.className).toContain("font-mono");
      expect(firstCard.querySelector<HTMLInputElement>('[data-slot="finding-select"]')?.checked).toBe(true);
      const fold = firstCard.querySelector<HTMLElement>('[data-slot="finding-actions"] button[aria-controls]')!;
      const detailId = fold.getAttribute("aria-controls")!;
      const detailWell = win.document.getElementById(detailId) as HTMLElement | null;
      expect(detailWell?.hidden).toBe(false);
      const fixWell = firstCard.querySelector<HTMLElement>('[data-slot="finding-fix"]')!;
      expect(fixWell).not.toBeNull();
      expect(fixWell.tagName.toLowerCase()).toBe("details");
      expect(fixWell.className).toContain("bg-(--surface-recessed)");
      expect(fixWell.textContent).toContain("ON CONFLICT DO NOTHING");
      await press(win, fold);
      expect(detailWell?.hidden).toBe(true);
      expect(fixWell.hidden).toBe(true);

      // Real FixPromptDrawer opens from the action bar.
      const copyBtn = container.querySelector<HTMLButtonElement>('[data-slot="copy-fix-prompt"]')!;
      await press(win, copyBtn);
      for (let i = 0; i < 10 && win.document.querySelector('[data-slot="fix-prompt-drawer"]') === null; i += 1) {
        await Bun.sleep(0);
      }
      expect(win.document.querySelector('[data-slot="fix-prompt-drawer"]')).not.toBeNull();

      // Tabs still switch to Reviews and Failures.
      const tabs = [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
      await press(win, tabs[1]);
      expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
    } finally {
      await unmount();
    }
  });

  test("?rerun=1 non-manager refusal banner and Verdict Summary strip render together for legacy payloads", async () => {
    const { container, unmount } = await mountDetailView(scene(), undefined, {
      url: "http://localhost/dashboard/targets/1?rerun=1",
      detailProps: { canManage: false },
    });
    try {
      expect(container.querySelector('[data-slot="rerun-refusal-banner"]')).not.toBeNull();
      expect(container.querySelector('[data-slot="verdict-summary"]')).not.toBeNull();
    } finally {
      await unmount();
    }
  });
});
