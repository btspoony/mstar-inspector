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
  test("renders single-score gate bar, exact absolute ticks, dual sheen and standalone 4D scorecard", async () => {
    const markup = renderBar({
      ...BASE_REVIEW,
      score: 54,
      confidence_pct: 78,
      confidence_tier: "medium",
      calibration_status: "beta",
      dimensions: DIMENSIONS_OBJECT,
    });
    await withMarkup(markup, (container) => {
      const bar = container.querySelector<HTMLElement>('[data-slot="score-gate-bar"]')!;
      expect(bar.querySelector('[data-slot="score-gate-value"]')?.textContent).toBe("54");
      expect(container.querySelector('[data-slot="verdict-summary"]')).toBeNull();
      const track = container.querySelector('[data-slot="score-gate-track"]')!;
      expect(track.className).toContain("bg-(--surface-recessed)");
      expect(track.getAttribute("aria-valuenow")).toBe("54");
      const fill = bar.querySelector<HTMLElement>('[data-slot="score-gate-fill"]')!;
      expect(fill.getAttribute("style")).toMatch(/width:\s*54%/);
      const floor = bar.querySelector<HTMLElement>('[data-slot="score-gate-floor"]')!;
      expect(floor.getAttribute("style")).toMatch(/left:\s*80%/);

      // Top bar is single-score only: no parallel confidence/calibration pills.
      expect(container.querySelector('[data-slot="score-confidence"]')).toBeNull();
      expect(container.querySelector('[data-slot="score-calibration"]')).toBeNull();

      // Ticks are absolutely positioned at their true percentages; 80 matches the 80 line.
      const ticks = [...bar.querySelectorAll<HTMLElement>('[data-slot="score-gate-tick"]')];
      expect(ticks.map((tick) => tick.textContent)).toEqual(["0", "25", "50", "80", "100"]);
      for (const tick of ticks) {
        expect(tick.className).toContain("absolute");
        expect(tick.style.left).toBe(`${tick.textContent}%`);
      }
      const tick80 = ticks.find((tick) => tick.textContent === "80")!;
      expect(tick80.style.left).toBe(floor.style.left);
      expect(tick80.className).toContain("-translate-x-1/2");

      // Dawn Brass dual radial sheen is token-based only.
      const bgImage = bar.getAttribute("style") ?? "";
      expect(bgImage.split("radial-gradient").length - 1).toBe(2);
      expect(bgImage).toContain("var(--");
      expect(bgImage).not.toContain("#");

      // Scorecard is its own .pn panel directly below .gt, with meta at the bottom.
      const scorecard = bar.nextElementSibling as HTMLElement;
      expect(scorecard?.getAttribute("data-slot")).toBe("score-dimensions");
      expect(scorecard.querySelectorAll('[data-slot="score-dimension"]')).toHaveLength(4);
      const naCard = scorecard.querySelector('[data-dimension="spec_alignment"]')!;
      expect(naCard.textContent).toContain("Not applicable (N/A)");
      expect(scorecard.querySelector('[data-slot="score-dimensions-meta"]')?.textContent).toContain("78%");
      expect(scorecard.querySelector('[data-slot="score-dimensions-meta"]')?.textContent).toContain("Beta");
      expect(container.textContent).not.toContain("R1 ↔ R2");
    });
  });

  test("supports dynamic gate threshold, localizes factors and parses string/JSON caps into bottom meta", async () => {
    const review: PullRequestLatestReview = {
      ...BASE_REVIEW,
      score: 75,
      confidence_pct: 88,
      confidence_tier: "high",
      calibration_status: "calibrated",
      caps: '["quick-depth","high-risk-unverified"]',
      dimensions: {
        correctness: {
          score: 82,
          weight: 45,
          factors: ["must-fix-finding", { code: "ci-failing" }, { label: "Custom factor note" }],
        },
      },
    };
    const markup = renderToStaticMarkup(
      createElement(ScoreGateBar, { locale: "en", review, gateMinScore: 70 }),
    );
    await withMarkup(markup, (container) => {
      const bar = container.querySelector<HTMLElement>('[data-slot="score-gate-bar"]')!;
      expect(bar.textContent).toContain("Above gate 70");
      expect(bar.querySelector<HTMLElement>('[data-slot="score-gate-floor"]')?.style.left).toBe("70%");
      expect(bar.querySelector('[data-slot="score-gate-floor-label"]')?.textContent).toBe("Gate 70");
      expect(container.querySelector('[data-slot="score-dimension"]')?.textContent).toContain("Must-fix findings");
      expect(container.querySelector('[data-slot="score-dimension"]')?.textContent).toContain("CI failing");
      expect(container.querySelector('[data-slot="score-dimension"]')?.textContent).toContain("Custom factor note");
      const caps = container.querySelector('[data-slot="score-meta-caps"]')?.textContent ?? "";
      expect(caps).toContain(t("en", "pullRequests.capLabels.quickDepth"));
      expect(caps).toContain(t("en", "pullRequests.capLabels.highRiskUnverified"));
      expect(caps).not.toContain("quick-depth");
      expect(container.querySelector('[data-slot="score-dimension-fill"]')?.className).toContain("bg-(--chart-2)");
    });
    const below = renderToStaticMarkup(
      createElement(ScoreGateBar, { locale: "zh_CN", review: { ...review, score: 60 }, gateMinScore: 70 }),
    );
    await withMarkup(below, (container) => {
      expect(container.querySelector('[data-slot="score-gate-bar"]')?.textContent).toContain("低于门禁 70");
    });
  });

  test("reads check_min_score and wire caps from detail in the mounted detail view", async () => {
    const review = {
      ...DETAIL.latest_review!,
      score: 78,
      caps: '["truncated-scopes"]',
      dimensions: DIMENSIONS_OBJECT,
    } as NonNullable<typeof DETAIL.latest_review>;
    const s = scene({}, { check_min_score: 70 }, review);
    const { container, unmount } = await mountDetailView(s);
    try {
      expect(container.querySelector<HTMLElement>('[data-slot="score-gate-floor"]')?.style.left).toBe("70%");
      expect(container.querySelector('[data-slot="score-gate-bar"]')?.textContent).toContain("Above gate 70");
      expect(container.querySelector('[data-slot="score-meta-caps"]')?.textContent).toContain(
        t("en", "pullRequests.capLabels.truncatedScopes"),
      );
    } finally {
      await unmount();
    }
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
    expect(review.dimensions?.correctness).toEqual({ score: 42, weight: 45, applicable: true, factors: ["atomicity"] });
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
  test("normal mode compacts rerun and copy side by side in the .ph header without billing text or aside/metric band", async () => {
    const { container, win, unmount } = await mountDetailView(
      scene({}, {}, { ...DETAIL.latest_review, score: 54, confidence_pct: 78, confidence_tier: "high" }),
    );
    try {
      const header = container.querySelector("header")!;
      const bar = header.querySelector('[data-slot="pr-detail-actionbar"]')!;
      const rerun = bar.querySelector('[data-slot="pr-rerun-action"]')!;
      const copy = bar.querySelector('[data-slot="copy-fix-prompt"]')!;
      expect(rerun).not.toBeNull();
      expect(copy).not.toBeNull();
      const panel = bar.querySelector('[data-slot="pr-rerun-panel"]')!;
      expect(panel).not.toBeNull();
      expect(panel.className).not.toContain("bg-(--surface-card)");
      expect(panel.className).not.toContain("p-4");
      expect(container.textContent).not.toContain(t("en", "pullRequests.rerunBillingDisclosure"));
      expect(container.querySelector('[data-slot="rerun-confirmation-banner"]')).toBeNull();
      expect(container.querySelector('[data-slot="score-gate-bar"]')).not.toBeNull();
      expect(container.querySelectorAll('[data-slot="score-confidence"]')).toHaveLength(0);
      expect(container.querySelectorAll('[data-slot="score-calibration"]')).toHaveLength(0);
      expect([...container.querySelectorAll('[role="tab"]')]).toHaveLength(3);
      expect(container.querySelector("aside")).toBeNull();
      expect(container.querySelector('[data-slot="metric-band"]')).toBeNull();
      expect(container.textContent).not.toContain("R1 ↔ R2");

      await press(win, rerun.querySelector("button"));
      expect(container.querySelector('[data-slot="rerun-confirm-inline"]')?.textContent).toContain(
        t("en", "pullRequests.rerunBillingDisclosure"),
      );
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
      expect(firstCard.querySelector<HTMLInputElement>('[data-slot="finding-select"]')?.className).toContain(
        "accent-(--tone-accent-fg)",
      );
      expect(firstCard.querySelector<HTMLElement>('[data-slot="finding"]') ?? firstCard).not.toBeNull();
      expect(firstCard.className).not.toContain("border-l-2");
      const fold = firstCard.querySelector<HTMLElement>('[data-slot="finding-actions"] button[aria-controls]')!;
      expect(fold.textContent).toBe(t("en", "pullRequests.hideDetails"));
      const detailId = fold.getAttribute("aria-controls")!;
      const detailWell = win.document.getElementById(detailId) as HTMLElement | null;
      expect(detailWell?.hidden).toBe(false);
      expect(detailWell?.className).toContain("bg-(--surface-recessed)");
      expect(detailWell?.textContent).toContain(t("en", "pullRequests.whyLabel"));
      const fixWell = firstCard.querySelector<HTMLElement>('[data-slot="finding-fix"]')!;
      expect(fixWell).not.toBeNull();
      expect(fixWell.tagName.toLowerCase()).toBe("div");
      expect(fixWell.textContent).toContain("ON CONFLICT DO NOTHING");
      expect(fixWell.querySelectorAll("details")).toHaveLength(0);
      await press(win, fold);
      expect(detailWell?.hidden).toBe(true);
      expect(fold.textContent).toBe(t("en", "pullRequests.showWhyFix"));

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
