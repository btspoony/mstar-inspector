import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { buildBreadcrumbModel } from "../../src/spa/shell";

const REPO = new URL("../../", import.meta.url).pathname;
const FIXTURE_PATH = join(REPO, "src/design-system/prototypes/dashboard-launch-polish.fixture.json");
const PROTOTYPE_PATH = join(REPO, "src/design-system/prototypes/dashboard-launch-polish.html");
const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as {
  version: number;
  prototype: string;
  prototypeRevision: string;
  singleScore: {
    range: [number, number];
    defaultGate: number;
    bannedSlots: string[];
    requiredSlots: string[];
  };
  breadcrumb: {
    slot: string;
    hiddenRoutes: string[];
    allowedDetailRoutes: string[];
    opaqueIdPatterns: string[];
  };
  cardGrammar: {
    containers: string[];
    settingsRowForbiddenClasses: string[];
  };
  insights: {
    tabs: string[];
    tab1: { kpiCount: number; chartCards: number; chartBottomDeltaPx: number; calibration: boolean };
    tab2: { kpiCount: number; kpiEqualHeight: boolean; calibrationBar: boolean; calibrationCollapsed: boolean };
    tab3: { kpiCount: number; kpiEqualHeight: boolean };
  };
  scoreGateBar: { ticks: number[]; gateTickPercent: number; tickAlignmentTolerancePx: number };
  dangerButton: { variant: string; forbiddenVariants: string[] };
  hiddenInvariants: { runtimeHarnessStrings: string[]; allowedOccurrences: number };
  redaction: { externalLinks: number; cdn: number; localProcessIds: number };
};

const PROTOTYPE = readFileSync(PROTOTYPE_PATH, "utf8");
const readSpa = (path: string) => readFileSync(join(REPO, "src/spa", path), "utf8");

describe("dashboard-launch-polish tracked prototype fixture", () => {
  test("declares the p1 single-score, breadcrumb and card grammar contract", () => {
    expect(FIXTURE.version).toBe(1);
    expect(FIXTURE.prototype).toBe("src/design-system/prototypes/dashboard-launch-polish.html");
    expect(FIXTURE.prototypeRevision).toBe("p1");
    expect(FIXTURE.singleScore.range).toEqual([0, 100]);
    expect(FIXTURE.singleScore.defaultGate).toBe(80);
    expect(FIXTURE.singleScore.bannedSlots).toEqual([
      "queue-confidence",
      "score-confidence",
      "review-confidence",
    ]);
    expect(FIXTURE.singleScore.requiredSlots).toEqual(["queue-score", "review-score", "score-gate-bar"]);
    expect(FIXTURE.breadcrumb.slot).toBe("topbar-breadcrumb");
    expect(FIXTURE.breadcrumb.hiddenRoutes).toContain("/dashboard/:ws/settings?tab=members");
    expect(FIXTURE.breadcrumb.allowedDetailRoutes).toEqual([
      "pr-detail",
      "repo-detail",
      "bot-detail",
      "app-detail",
    ]);
    expect(FIXTURE.cardGrammar.containers).toEqual([".pn", ".mbd", ".kp", ".fc", ".dt"]);
    expect(FIXTURE.cardGrammar.settingsRowForbiddenClasses).toContain("md:border-l");
    expect(FIXTURE.insights.tabs).toEqual(["trends", "quality", "usage"]);
    expect(FIXTURE.insights.tab1.kpiCount).toBe(3);
    expect(FIXTURE.insights.tab1.chartCards).toBe(2);
    expect(FIXTURE.insights.tab1.chartBottomDeltaPx).toBe(1);
    expect(FIXTURE.insights.tab1.calibration).toBe(false);
    expect(FIXTURE.insights.tab2.kpiCount).toBe(4);
    expect(FIXTURE.insights.tab2.kpiEqualHeight).toBe(true);
    expect(FIXTURE.insights.tab2.calibrationBar).toBe(true);
    expect(FIXTURE.insights.tab3.kpiCount).toBe(4);
    expect(FIXTURE.scoreGateBar.ticks).toEqual([0, 25, 50, 80, 100]);
    expect(FIXTURE.scoreGateBar.gateTickPercent).toBe(80);
    expect(FIXTURE.scoreGateBar.tickAlignmentTolerancePx).toBe(2);
    expect(FIXTURE.dangerButton.variant).toBe("destructive");
    expect(FIXTURE.dangerButton.forbiddenVariants).toEqual(["destructive-outline"]);
    expect(FIXTURE.hiddenInvariants.runtimeHarnessStrings).toEqual(["Runtime Harness", "Sandbox Runtime"]);
    expect(FIXTURE.hiddenInvariants.allowedOccurrences).toBe(0);
    expect(FIXTURE.redaction).toEqual({ externalLinks: 0, cdn: 0, localProcessIds: 0 });
  });

  test("prototype is self-contained, redacted and single-score synced", () => {
    expect(PROTOTYPE).toContain("<!DOCTYPE html>");
    expect(PROTOTYPE).not.toMatch(/https?:\/\//i);
    expect(PROTOTYPE).not.toMatch(/<script[^>]+src=/i);
    expect(PROTOTYPE).not.toMatch(/<link[^>]+href=/i);
    expect(PROTOTYPE).not.toContain("@import");
    for (const banned of FIXTURE.singleScore.bannedSlots) {
      expect(PROTOTYPE).not.toContain(banned);
    }
    for (const hidden of FIXTURE.hiddenInvariants.runtimeHarnessStrings) {
      expect(PROTOTYPE).not.toContain(hidden);
    }
    for (const forbidden of FIXTURE.cardGrammar.settingsRowForbiddenClasses) {
      expect(PROTOTYPE).not.toContain(forbidden);
    }
    for (const container of FIXTURE.cardGrammar.containers) {
      expect(PROTOTYPE).toContain(container.slice(1));
    }
    expect(PROTOTYPE).toContain(".bdg-btn");
    expect(PROTOTYPE).toContain(".gml");
    expect(PROTOTYPE).toContain("Gate 80");
    expect(PROTOTYPE).toContain(".cal");
    for (const tab of FIXTURE.insights.tabs) {
      expect(PROTOTYPE).toContain(`data-section="${tab}"`);
    }
    expect(PROTOTYPE).toContain("<svg");
    expect(PROTOTYPE).toContain("Provider / model");
  });

  test("prototype carries no local process identifiers", () => {
    expect(PROTOTYPE).not.toMatch(/\.mstar\//);
    expect(PROTOTYPE).not.toMatch(/\bI-\d{6}\b/);
    expect(PROTOTYPE).not.toMatch(/\bplan-\d/);
    expect(PROTOTYPE).not.toMatch(/\biter-\d/);
    for (const banned of ["t2" + "pt", "Track " + "1", "Track " + "2", "memo" + "-", "val" + "-"]) {
      expect(PROTOTYPE).not.toContain(banned);
    }
  });
});

describe("p1 structural contract in the SPA source", () => {
  test("first-level pages and in-page tabs never return a multi-segment breadcrumb", () => {
    for (const [pathname, search] of [
      ["/dashboard/acme/settings", "?tab=members"],
      ["/dashboard/acme/settings", "?tab=billing"],
      ["/dashboard/acme/settings", ""],
      ["/dashboard/acme/insights", "?section=quality"],
      ["/dashboard/acme/prs", ""],
      ["/dashboard/acme/repos", ""],
      ["/dashboard/acme/bots", ""],
      ["/dashboard/acme/apps", ""],
    ] as const) {
      const segments = buildBreadcrumbModel("en", pathname, search);
      expect(segments, `${pathname}${search}`).toHaveLength(1);
    }
    expect(buildBreadcrumbModel("en", "/dashboard/acme/prs", "?pr=acme/api/418")).toHaveLength(2);
    expect(buildBreadcrumbModel("en", "/dashboard/acme/repos/tgt_web", "", { repoLabel: "acme/web" })).toHaveLength(2);
  });

  test("app-detail never leaks an opaque app_/bot-/tgt_/UUID breadcrumb label", () => {
    for (const appId of ["app_123", "bot-abc", "tgt_9", "550e8400-e29b-41d4-a716-446655440000"]) {
      const segments = buildBreadcrumbModel("en", `/dashboard/apps/${appId}`, "");
      expect(segments.map((segment) => segment.label).join(" ")).not.toContain(appId);
      expect(segments).toHaveLength(1);
    }
  });

  test("SettingsRow carries no vertical divider and the danger variant has no outline twin", () => {
    expect(readSpa("components/SettingsRow.tsx")).not.toContain("md:border-l");
    expect(readFileSync(join(REPO, "src/design-system/primitives/button.tsx"), "utf8")).not.toContain(
      '"destructive-outline"',
    );
  });

  test("no side-by-side confidence slots remain in the PR queue, PR detail or reviews surfaces", () => {
    const sources = [
      readSpa("components/PrQueueStream.tsx"),
      readSpa("pages/PrQueuePage.tsx"),
      readSpa("pages/AppPullRequestsTab.tsx"),
      readSpa("pages/PullRequestDetail.tsx"),
      readSpa("components/ScoreGateBar.tsx"),
    ].join("\n");
    for (const slot of FIXTURE.singleScore.bannedSlots) {
      expect(sources).not.toContain(slot);
    }
  });
});
