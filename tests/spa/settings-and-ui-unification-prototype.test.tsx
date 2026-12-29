import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { t } from "../../src/i18n";
import { reviewAttribution } from "../../src/spa/pages/pullRequestDetailModel";

const REPO = new URL("../../", import.meta.url).pathname;
const FIXTURE_PATH = join(REPO, "src/design-system/prototypes/settings-and-ui-unification.fixture.json");
const PROTOTYPE_PATH = join(REPO, "src/design-system/prototypes/settings-and-ui-unification.html");
const DASHBOARD_POLISH_PATH = join(REPO, "src/design-system/prototypes/dashboard-launch-polish.html");
const KNOWLEDGE_PATH = join(REPO, ".agents/knowledge/best-practices/unified-settings-card-and-row-grammar.md");
const CHANGELOG_FRAGMENT = "settings-ui-unification.md";

function resolveChangelogFragmentPath(filename: string): string | null {
  const unreleased = join(REPO, ".changes/unreleased", filename);
  if (existsSync(unreleased)) return unreleased;
  const archive = join(REPO, ".changes/archive");
  for (const dir of readdirSync(archive)) {
    const candidate = join(archive, dir, filename);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as {
  version: number;
  prototype: string;
  prototypeRevision: string;
  settingsCard: {
    slot: string;
    surface: string;
    border: string;
    dangerBorder: string;
    radiusToken: string;
    headerPadding: string;
    bodyPadding: string;
    flushPadding: string;
    tones: string[];
  };
  settingsTabs: string[];
  reviewPolicyCards: {
    workspace: string[];
    repository: string[];
    forbiddenSubHeading: string;
  };
  membersTable: {
    columns: string[];
    seatChipInHeader: boolean;
    inviteInHeader: boolean;
    forbiddenSlots: string[];
  };
  dangerCard: { tone: string; region: string; titleKey: string };
  reviewHistoryRow: {
    rowPaddingX: string;
    rowPaddingY: string;
    countsGap: string;
    timeAlign: string;
    forbiddenClasses: string[];
  };
  sharedBadge: {
    tone: string;
    strength: string;
    labelKey: string;
    forbiddenColumnKey: string;
    forbiddenRawField: string;
  };
  botDetail: { forbiddenButtonKeys: string[] };
  scorecardTitle: { key: string; required: string[]; forbidden: string[] };
  hiddenInvariants: { runtimeHarnessStrings: string[]; allowedOccurrences: number };
  redaction: { externalLinks: number; cdn: number; localProcessIds: number };
};

const PROTOTYPE = readFileSync(PROTOTYPE_PATH, "utf8");
const readSpa = (path: string) => readFileSync(join(REPO, "src/spa", path), "utf8");

describe("settings-and-ui-unification tracked prototype fixture", () => {
  test("declares the SettingsCard, settings tabs, row and badge contract", () => {
    expect(FIXTURE.version).toBe(1);
    expect(FIXTURE.prototype).toBe("src/design-system/prototypes/settings-and-ui-unification.html");
    expect(FIXTURE.prototypeRevision).toBe("p1");
    expect(FIXTURE.settingsCard.slot).toBe("settings-card");
    expect(FIXTURE.settingsCard.surface).toBe("var(--surface-card)");
    expect(FIXTURE.settingsCard.border).toBe("1px solid var(--border-subtle)");
    expect(FIXTURE.settingsCard.dangerBorder).toBe("var(--tone-danger-border)");
    expect(FIXTURE.settingsCard.radiusToken).toBe("--radius-container");
    expect(FIXTURE.settingsCard.headerPadding).toBe("14px 20px");
    expect(FIXTURE.settingsCard.bodyPadding).toBe("16px 20px");
    expect(FIXTURE.settingsCard.flushPadding).toBe("0");
    expect(FIXTURE.settingsCard.tones).toEqual(["default", "danger"]);
    expect(FIXTURE.settingsTabs).toEqual([
      "plan-usage",
      "billing",
      "review-policy",
      "mcp",
      "members",
      "configuration",
    ]);
    expect(FIXTURE.reviewPolicyCards.workspace).toEqual([
      "reviewPolicyCardTriggers",
      "reviewPolicyCardEligibility",
      "reviewRules.heading",
    ]);
    expect(FIXTURE.reviewPolicyCards.repository).toEqual([
      "targets.settings.sectionTriggers",
      "targets.settings.sectionEligibility",
      "reviewRules.heading",
    ]);
    expect(FIXTURE.membersTable.columns).toEqual([
      "members.membersLabel",
      "members.roleLabel",
      "members.tableJoined",
      "members.tableActions",
    ]);
    expect(FIXTURE.membersTable.seatChipInHeader).toBe(true);
    expect(FIXTURE.membersTable.inviteInHeader).toBe(true);
    expect(FIXTURE.membersTable.forbiddenSlots).toEqual(["group-card", "list-row"]);
    expect(FIXTURE.dangerCard.tone).toBe("danger");
    expect(FIXTURE.reviewHistoryRow.rowPaddingX).toBe("px-4");
    expect(FIXTURE.reviewHistoryRow.rowPaddingY).toBe("py-3.5");
    expect(FIXTURE.reviewHistoryRow.countsGap).toBe("gap-x-2");
    expect(FIXTURE.reviewHistoryRow.timeAlign).toBe("text-right");
    expect(FIXTURE.sharedBadge).toMatchObject({
      tone: "accent",
      strength: "soft",
      labelKey: "bots.stateShared",
      forbiddenColumnKey: "bots.fieldSharing",
    });
    expect(FIXTURE.botDetail.forbiddenButtonKeys).toEqual([
      "botDetail.goToConfig",
      "botDetail.backToOverview",
    ]);
    expect(FIXTURE.scorecardTitle.required).toEqual(["四维评分卡", "4-Dimension Scorecard"]);
    expect(FIXTURE.scorecardTitle.forbidden).toEqual(["Scoring V2"]);
    expect(FIXTURE.hiddenInvariants.runtimeHarnessStrings).toEqual(["Runtime Harness", "Sandbox Runtime"]);
    expect(FIXTURE.hiddenInvariants.allowedOccurrences).toBe(0);
    expect(FIXTURE.redaction).toEqual({ externalLinks: 0, cdn: 0, localProcessIds: 0 });
  });

  test("prototype is self-contained, redacted and carries no local process identifiers", () => {
    expect(PROTOTYPE).toContain("<!DOCTYPE html>");
    expect(PROTOTYPE).not.toMatch(/<script[^>]+src=/i);
    expect(PROTOTYPE).not.toMatch(/<link[^>]+href=/i);
    expect(PROTOTYPE).not.toContain("@import");
    expect(PROTOTYPE).not.toMatch(/\.mstar\//);
    expect(PROTOTYPE).not.toMatch(/\bI-\d{6}\b/);
    expect(PROTOTYPE).not.toMatch(/\bplan-\d/);
    expect(PROTOTYPE).not.toMatch(/\biter-\d/);
    for (const hidden of FIXTURE.hiddenInvariants.runtimeHarnessStrings) {
      expect(PROTOTYPE).not.toContain(hidden);
    }
    for (const marker of [".pn", ".pn-hd", ".pn-bd", ".srw", ".rcnt", ".rr", "四维评分卡", "4-Dimension Scorecard"]) {
      expect(PROTOTYPE).toContain(marker);
    }
  });
});

describe("p1 structural contract in the SPA source", () => {
  test("SettingsCard is exported from the design-system pattern tier and root barrel", () => {
    const index = readFileSync(join(REPO, "src/design-system/patterns/index.ts"), "utf8");
    const root = readFileSync(join(REPO, "src/design-system/index.ts"), "utf8");
    const card = readFileSync(join(REPO, "src/design-system/patterns/settings-card.tsx"), "utf8");
    expect(index).toContain('export * from "./settings-card"');
    expect(root).toContain('export * from "./patterns"');
    expect(card).toContain('data-slot="settings-card"');
    expect(card).toContain("tone");
    expect(card).toContain("flush");
    expect(card).toContain('tone === "danger"');
  });

  test("all workspace settings tabs render inside SettingsCard with no naked FlowSection", () => {
    const settingsPage = readSpa("pages/WorkspaceSettingsPage.tsx");
    const defaults = readSpa("pages/WorkspaceDefaultsTab.tsx");
    const target = readSpa("pages/TargetSettingsTab.tsx");
    const mcp = readSpa("pages/WorkspaceMcpTokensRow.tsx");
    const members = readSpa("pages/MembersPage.tsx");
    const rules = readSpa("pages/ReviewRulesCard.tsx");
    const plan = readSpa("pages/WorkspacePlanUsage.tsx");
    const billing = readSpa("pages/WorkspaceBillingTab.tsx");
    for (const source of [settingsPage, defaults, target, mcp, members, rules, plan, billing]) {
      expect(source).toContain("SettingsCard");
    }
    expect(mcp).not.toContain("FlowSection");
    expect(members).not.toContain("GroupCard");
    expect(members).not.toContain("ListRow");
    expect(members).toContain("DataTable");
    expect(defaults).toContain("cards");
    expect(defaults).toContain('section="all"');
    expect(target).toContain("cards");
    expect(target).toContain('section="all"');
    expect(target).not.toContain("sectionState");
    expect(settingsPage).toContain('tone="danger"');
    expect(settingsPage).toContain("workspace.infoHeading");
    expect(settingsPage).toContain("workspace.dangerHeading");
  });

  test("PR detail review rows use px-4 py-3.5, spaced counts, dedup attribution and right-aligned time", () => {
    const detail = readSpa("pages/PullRequestDetail.tsx");
    expect(detail).toContain("px-4 py-3.5");
    expect(detail).toContain("gap-x-2");
    expect(detail).toContain('data-slot="review-meta"');
    expect(detail).not.toContain("w-20 shrink-0 items-center justify-center");
    expect(detail).not.toContain('{" · "}');
    expect(t("en", "pullRequests.scoringScorecard")).toBe("4-Dimension Scorecard");
    expect(t("zh_CN", "pullRequests.scoringScorecard")).toBe("四维评分卡");
    for (const locale of ["en", "zh_CN"] as const) {
      expect(t(locale, "pullRequests.scoringScorecard")).not.toContain("Scoring V2");
    }
    expect(
      reviewAttribution("en", {
        model: "opencode-go/deepseek-v4.1-flash",
        provider: "b0-opencode-go/deepseek-v4.1-flash",
      }),
    ).toBe("opencode-go/deepseek-v4.1-flash");
    expect(reviewAttribution("en", { model: "b0-model-x", provider: "model-x" })).toBe("model-x");
    expect(reviewAttribution("en", { model: "same", provider: "same" })).toBe("same");
  });

  test("shared bots carry one inline soft Shared badge and no Sharing column", () => {
    const insights = readSpa("pages/AppInsightsTab.tsx");
    const bots = readSpa("pages/BotsPage.tsx");
    const botDetail = readSpa("pages/BotDetailPage.tsx");
    expect(insights).not.toContain("{row.bot_scope ?");
    expect(insights).toContain('row.bot_scope === "shared"');
    expect(insights).toContain('"bots.stateShared"');
    expect(bots).not.toContain("bots.fieldSharing");
    expect(bots).not.toContain("bots.stateOwn");
    expect(bots).toContain('"bots.stateShared"');
    expect(botDetail).not.toContain("botDetail.goToConfig");
    expect(botDetail).not.toContain("botDetail.backToOverview");
    expect(t("zh_CN", "bots.stateShared")).toBe("共享");
    expect(t("en", "bots.stateShared")).toBe("Shared");
  });

  test("dashboard-launch-polish prototype has no Scoring V2 or Go-to-config drift", () => {
    const polish = readFileSync(DASHBOARD_POLISH_PATH, "utf8");
    expect(polish).not.toContain("Scoring V2");
    expect(polish).not.toContain("前往配置");
    expect(polish).not.toContain("Go to config");
  });

  test("knowledge capture and bilingual changelog are tracked", () => {
    expect(existsSync(KNOWLEDGE_PATH)).toBe(true);
    const changelogPath = resolveChangelogFragmentPath(CHANGELOG_FRAGMENT);
    expect(changelogPath).not.toBeNull();
    if (!changelogPath) throw new Error("changelog fragment not found");
    expect(existsSync(changelogPath)).toBe(true);
    const knowledge = readFileSync(KNOWLEDGE_PATH, "utf8");
    expect(knowledge.startsWith("---")).toBe(true);
    expect(knowledge).toContain("Unified settings card");
    const changelog = readFileSync(changelogPath, "utf8");
    expect(changelog).toContain("category: Changed");
    expect(changelog).toContain("<!-- CN -->");
  });
});
