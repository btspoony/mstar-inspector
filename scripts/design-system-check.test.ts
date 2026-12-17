/**
 * why: Fixture tests for the static UX grammar rules and drift report
 * (`src/design-system/ux-rules.ts`). Every case is proved from synthetic source
 * text; the pure scanners never execute SPA code or touch the filesystem.
 */
import { describe, expect, test } from "bun:test";

import {
  CORE_ADMIN_NOISE_PATTERNS,
  DRIFT_PAGES,
  DRIFT_THRESHOLDS,
  RETIRED_PRIMITIVES,
  UX_ALLOWLIST,
  UX_CONFIG_OWNERSHIP,
  buildDriftReport,
  driftThresholdViolations,
  matchCoreAdminNoise,
  scanConfigOwnership,
  scanRawEnumOptions,
  scanRetiredPrimitives,
  scanSaveLabels,
  scanSoftDrift,
  type DriftReport,
  type UxSourceFile,
} from "../src/design-system/ux-rules";

const PAGE_HEADER = `import { PageHeader } from "@/components/PageHeader";\n`;
const CLEAN_PAGES: UxSourceFile[] = [
  { file: "src/spa/pages/TargetsPage.tsx", text: `${PAGE_HEADER}export const P = () => <PageHeader title="r" />;\n` },
  { file: "src/spa/pages/AppsPage.tsx", text: `${PAGE_HEADER}export const P = () => <PageHeader title="a" />;\n` },
  { file: "src/spa/pages/BotsPage.tsx", text: `${PAGE_HEADER}export const P = () => <PageHeader title="b" />;\n` },
  { file: "src/spa/pages/MembersPage.tsx", text: `${PAGE_HEADER}export const P = () => <PageHeader title="m" />;\n` },
  {
    file: "src/spa/pages/WorkspaceSettingsPage.tsx",
    text: `${PAGE_HEADER}export const P = () => <PageHeader title="w" />;\n`,
  },
  { file: "src/spa/pages/WorkspacePlanUsage.tsx", text: `export const P = () => <section />;\n` },
  { file: "src/spa/pages/SettingsPage.tsx", text: `export const P = () => <section />;\n` },
];

describe("save label rule", () => {
  test("rejects noun-bearing save labels in both locales and admin dictionaries", () => {
    const files: UxSourceFile[] = [
      {
        file: "src/i18n/zh-CN.ts",
        text: `export const zhCN = {
  common: { save: "保存", saving: "保存中…", saveFailed: "无法保存更改。" },
  workspace: { nameSave: "保存名称", description: "点击保存后生效" },
  settings: { defaultApp: { save: "设为默认应用", saved: "已保存。" } },
};\n`,
      },
      {
        file: "src/i18n/en.ts",
        text: `export const en = {
  common: { save: "Save", saving: "Saving…", saved: "Saved." },
  settings: { saveChain: "Save model chain" },
  // saveExample: "Save from a comment"
};\n`,
      },
      {
        file: "src/i18n/admin/zh-CN.ts",
        text: `export const zhCNAdmin = { admin: { runtime: { reconcileSave: "保存协调器设置" } } };\n`,
      },
    ];
    const report = scanSaveLabels(files);
    expect(report.checkedFiles).toBe(3);
    expect(report.findings).toEqual([
      {
        rule: "save-labels",
        file: "src/i18n/admin/zh-CN.ts",
        line: 1,
        key: "admin.runtime.reconcileSave",
        message: 'save label "保存协调器设置" must be one of 保存, 保存中…, Save, Saving…',
      },
      {
        rule: "save-labels",
        file: "src/i18n/en.ts",
        line: 3,
        key: "settings.saveChain",
        message: 'save label "Save model chain" must be one of 保存, 保存中…, Save, Saving…',
      },
      {
        rule: "save-labels",
        file: "src/i18n/zh-CN.ts",
        line: 3,
        key: "workspace.nameSave",
        message: 'save label "保存名称" must be one of 保存, 保存中…, Save, Saving…',
      },
    ]);
  });

  test("walks every const dictionary declaration in source order", () => {
    const bad = scanSaveLabels([
      {
        file: "src/i18n/en.ts",
        text: `const common = {
  labels: { saveAll: "Save all" },
  save: "Save",
};
export const en = {
  settings: { saveModels: "Save models", saving: "Saving…" },
};\n`,
      },
    ]);
    expect(bad.findings.map(({ line, key }) => ({ line, key }))).toEqual([
      { line: 2, key: "labels.saveAll" },
      { line: 6, key: "settings.saveModels" },
    ]);

    const corrected = scanSaveLabels([
      {
        file: "src/i18n/en.ts",
        text: `const common = {
  save: "Save",
  saving: "Saving…",
};
export const en = {
  settings: { saveModels: "Save", saved: "Saved." },
};\n`,
      },
    ]);
    expect(corrected.findings).toEqual([]);
  });

  test("walks default-export dictionaries and helper-plus-default declarations", () => {
    const defaultOnly = scanSaveLabels([
      {
        file: "src/i18n/en.ts",
        text: `export default {
  settings: { saveModels: "Save models" },
};\n`,
      },
    ]);
    expect(defaultOnly.findings.map(({ line, key }) => ({ line, key }))).toEqual([
      { line: 2, key: "settings.saveModels" },
    ]);

    const helperPlusDefault = scanSaveLabels([
      {
        file: "src/i18n/en.ts",
        text: `import type { Dictionary } from "./types";
const helper = {
  labels: { saveAll: "Save all" },
};

export default {
  settings: { saveModels: "Save models" },
};\n`,
      },
    ]);
    expect(helperPlusDefault.findings.map(({ line, key }) => ({ line, key }))).toEqual([
      { line: 3, key: "labels.saveAll" },
      { line: 7, key: "settings.saveModels" },
    ]);

    const nonObjectDefault = scanSaveLabels([
      {
        file: "src/i18n/en.ts",
        text: `import type { Dictionary } from "./types";
const helper = {
  labels: { saveAll: "Save all" },
};
export default helper;
export const later = {
  settings: { saveModels: "Save models" },
};\n`,
      },
    ]);
    expect(nonObjectDefault.findings.map(({ line, key }) => ({ line, key }))).toEqual([
      { line: 3, key: "labels.saveAll" },
      { line: 7, key: "settings.saveModels" },
    ]);

    const corrected = scanSaveLabels([
      {
        file: "src/i18n/en.ts",
        text: `const helper = {
  labels: { saveAll: "Save", saving: "Saving…" },
};

export default {
  settings: { saveModels: "Save", saved: "Saved." },
};\n`,
      },
    ]);
    expect(corrected.findings).toEqual([]);
  });

  test("accepts the four allowed labels, status copy, non-save keys and non-i18n files", () => {
    const files: UxSourceFile[] = [
      {
        file: "src/i18n/zh-CN.ts",
        text: `export const zhCN = {
  common: { save: "保存", saving: "保存中…" },
  workspace: { nameSaved: "工作区名称已更新。", description: "保存后生效" },
};\n`,
      },
      {
        file: "src/i18n/en.ts",
        text: `export const en = {
  common: { save: "Save", saving: "Saving…" },
  settings: { defaultApp: { saved: "Saved." } },
};\n`,
      },
      { file: "src/spa/pages/SettingsPage.tsx", text: `const save = "保存名称";\n` },
    ];
    expect(scanSaveLabels(files).findings).toEqual([]);
    expect(scanSaveLabels(files).checkedFiles).toBe(2);
  });
});

describe("raw enum option rule", () => {
  test("rejects raw literal SelectItem bodies and ignores the value attribute", () => {
    const files: UxSourceFile[] = [
      {
        file: "src/spa/pages/SettingsPage.tsx",
        text: `export const A = () => (
  <>
    <SelectItem value="preempt">preempt</SelectItem>
    <SelectItem value="coalesce_wait">coalesce_wait</SelectItem>
    <SelectItem value="保存名称">
      saved
    </SelectItem>
  </>
);\n`,
      },
    ];
    const report = scanRawEnumOptions(files);
    expect(report.checkedFiles).toBe(1);
    expect(report.findings.map(({ file, line, key }) => ({ file, line, key }))).toEqual([
      { file: "src/spa/pages/SettingsPage.tsx", line: 3, key: "preempt" },
      { file: "src/spa/pages/SettingsPage.tsx", line: 4, key: "coalesce_wait" },
      { file: "src/spa/pages/SettingsPage.tsx", line: 6, key: "saved" },
    ]);
  });

  test("accepts wrapped expressions, localized values, JSX children and self-closing items", () => {
    const files: UxSourceFile[] = [
      {
        file: "src/spa/pages/SettingsPage.tsx",
        text: `export const A = () => (
  <>
    <SelectItem value="preempt">{t(locale, "strategy.preempt")}</SelectItem>
    <SelectItem value="x" onSelect={() => console.log(">")}>
      {t(locale, "x")}
    </SelectItem>
    <SelectItem value="all"><span>All</span></SelectItem>
    <SelectItem value="empty"></SelectItem>
    <SelectItem value="none" />
  </>
);\n`,
      },
      { file: "src/spa/pages/SettingsPage.ts", text: `<SelectItem value="x">raw</SelectItem>` },
    ];
    expect(scanRawEnumOptions(files).findings).toEqual([]);
    expect(scanRawEnumOptions(files).checkedFiles).toBe(1);
  });

  test("rejects direct literal text beside icons, expressions and mixed children", () => {
    const files: UxSourceFile[] = [
      {
        file: "src/spa/pages/SettingsPage.tsx",
        text: `export const A = () => (
  <>
    <SelectItem value="preempt"><Icon />preempt</SelectItem>
    <SelectItem value="coalesce_wait">{icon}coalesce_wait{suffix}</SelectItem>
    <SelectItem value="member">member <CheckIcon /></SelectItem>
  </>
);\n`,
      },
    ];
    expect(scanRawEnumOptions(files).findings.map(({ line, key }) => ({ line, key }))).toEqual([
      { line: 3, key: "preempt" },
      { line: 4, key: "coalesce_wait" },
      { line: 5, key: "member" },
    ]);
  });

  test("accepts localized mixed children around icons and expressions", () => {
    const files: UxSourceFile[] = [
      {
        file: "src/spa/pages/SettingsPage.tsx",
        text: `export const A = () => (
  <>
    <SelectItem value="preempt"><Icon />{t(locale, "strategy.preempt")}</SelectItem>
    <SelectItem value="coalesce_wait">{icon}{t(locale, "strategy.coalesceWait")}{suffix}</SelectItem>
    <SelectItem value="member"><span>{t(locale, "members.role.member")}</span></SelectItem>
    <SelectItem value="x" aria-label="preempt">{t(locale, "x")}</SelectItem>
  </>
);\n`,
      },
    ];
    expect(scanRawEnumOptions(files).findings).toEqual([]);
  });

  test("deduplicates identical raw bodies in one file", () => {
    const files: UxSourceFile[] = [
      {
        file: "src/spa/pages/SettingsPage.tsx",
        text: `<SelectItem value="a">preempt</SelectItem>\n<SelectItem value="b">preempt</SelectItem>\n`,
      },
    ];
    expect(scanRawEnumOptions(files).findings).toHaveLength(1);
  });
});

describe("retired primitive rule", () => {
  test("rejects StatGrid and StatCard imports/JSX once per file and primitive", () => {
    const files: UxSourceFile[] = [
      {
        file: "src/spa/pages/MembersPage.tsx",
        text: `import { StatGrid } from "@/components/Legacy";
import { StatCard } from "@/components/Legacy";
export const A = () => (
  <StatGrid>
    <StatCard />
    <StatCard />
  </StatGrid>
);\n`,
      },
    ];
    const report = scanRetiredPrimitives(files);
    expect(report.checkedFiles).toBe(1);
    expect(report.findings.map(({ key, line }) => ({ key, line }))).toEqual([
      { key: "StatGrid", line: 1 },
      { key: "StatCard", line: 2 },
    ]);
  });

  test("accepts pages without retired primitives and ignores non-page files", () => {
    const files: UxSourceFile[] = [
      {
        file: "src/spa/pages/MembersPage.tsx",
        text: `// StatCard in a comment is not a use\nconst label = "StatCards";\nexport const A = () => <MetricBand metrics={[]} />;\n`,
      },
      { file: "src/spa/components/StatCard.tsx", text: `export const StatCard = () => <div />;\n` },
    ];
    expect(scanRetiredPrimitives(files).findings).toEqual([]);
    expect(scanRetiredPrimitives(files).checkedFiles).toBe(1);
  });

  test("registry is exactly StatGrid and StatCard", () => {
    expect([...RETIRED_PRIMITIVES]).toEqual(["StatGrid", "StatCard"]);
  });
});

describe("config ownership rule", () => {
  test("rejects platform identifiers in forbidden tenant files", () => {
    const files: UxSourceFile[] = [
      {
        file: "src/spa/pages/SettingsPage.tsx",
        text: `export const card = () => <input data-owner="max_concurrent_reviews" />;\n`,
      },
    ];
    const report = scanConfigOwnership(files);
    expect(report.checkedFiles).toBe(1);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      rule: "config-ownership",
      file: "src/spa/pages/SettingsPage.tsx",
      line: 1,
      key: "review.concurrency.workspace_default",
    });
  });

  test("forbids check-min-score and removed routes in dashboard/index.ts, allowing targets/defaults", () => {
    const routeFile: UxSourceFile = {
      file: "src/dashboard/index.ts",
      text: `const routes = [
  { method: "get", path: "/api/settings/check-min-score" },
  { method: "post", path: "/api/targets/defaults" },
];\n`,
    };
    const rejected = scanConfigOwnership([routeFile]);
    expect(rejected.findings).toHaveLength(1);
    expect(rejected.findings[0]).toMatchObject({
      rule: "config-ownership",
      file: "src/dashboard/index.ts",
      line: 2,
      key: "workspace.check_min_score",
    });

    const allowed = scanConfigOwnership([
      {
        file: "src/dashboard/index.ts",
        text: `const routes = [{ method: "post", path: "/api/targets/defaults" }];\n`,
      },
    ]);
    expect(allowed.findings).toEqual([]);
  });

  test("accepts corrected tenant files and registry rows keep the declared shape", () => {
    const files: UxSourceFile[] = [
      { file: "src/spa/pages/SettingsPage.tsx", text: `const path = "/api/targets/defaults";\n` },
      { file: "src/spa/pages/WorkspaceSettingsPage.tsx", text: `const rows = [];\n` },
      { file: "src/dashboard/index.ts", text: `const path = "/api/targets/defaults";\n` },
    ];
    expect(scanConfigOwnership(files).findings).toEqual([]);
    expect(UX_CONFIG_OWNERSHIP.length).toBeGreaterThan(0);
    for (const row of UX_CONFIG_OWNERSHIP) {
      expect(["platform", "workspace", "app"]).toContain(row.owner);
      expect(Array.isArray(row.forbiddenFiles)).toBe(true);
      expect(Array.isArray(row.forbiddenPaths)).toBe(true);
      expect(Array.isArray(row.tokens)).toBe(true);
    }
    expect(UX_CONFIG_OWNERSHIP.some((row) => row.forbiddenPaths.includes("/api/settings/check-min-score"))).toBe(true);
    expect(UX_CONFIG_OWNERSHIP.some((row) => row.forbiddenPaths.includes("/api/targets/defaults"))).toBe(false);
  });
});

describe("determinism, deduplication and registries", () => {
  test("repeated and shuffled inputs produce identical findings and drift reports", () => {
    const files: UxSourceFile[] = [
      {
        file: "src/i18n/zh-CN.ts",
        text: `export const zhCN = { workspace: { nameSave: "保存名称", concurrencySave: "保存并发数" } };\n`,
      },
      {
        file: "src/spa/pages/SettingsPage.tsx",
        text: `${PAGE_HEADER}export const P = () => <><PageHeader title="s" /><SelectItem value="preempt">preempt</SelectItem></>;\n`,
      },
      {
        file: "src/spa/pages/MembersPage.tsx",
        text: `${PAGE_HEADER}import { StatCard } from "@/components/StatCard";\nexport const P = () => <><PageHeader title="m" /><StatCard /></>;\n`,
      },
      {
        file: "src/dashboard/index.ts",
        text: `const routes = [{ path: "/api/settings/check-min-score" }];\n`,
      },
      {
        file: "src/spa/pages/WorkspaceSettingsPage.tsx",
        text: `${PAGE_HEADER}export const P = () => <PageHeader title="w" />;\nconst card = "WorkspaceConcurrencyCard";\n`,
      },
    ];
    const first = {
      save: scanSaveLabels(files),
      enums: scanRawEnumOptions(files),
      retired: scanRetiredPrimitives(files),
      config: scanConfigOwnership(files),
      drift: buildDriftReport(files),
    };
    const reversed = [...files].reverse();
    const second = {
      save: scanSaveLabels(reversed),
      enums: scanRawEnumOptions(reversed),
      retired: scanRetiredPrimitives(reversed),
      config: scanConfigOwnership(reversed),
      drift: buildDriftReport(reversed),
    };
    expect(second).toEqual(first);
    expect(scanSaveLabels(files)).toEqual(first.save);
    expect(buildDriftReport(files)).toEqual(first.drift);

    const sortedKeys = first.save.findings.map(({ rule, file, line, key }) => `${rule}|${file}|${line}|${key}`);
    expect(sortedKeys).toEqual([...sortedKeys].sort());
  });

  test("empty allowlist, 22 core noise pattern ids and six named drift pages", () => {
    expect(UX_ALLOWLIST).toEqual([]);
    expect(CORE_ADMIN_NOISE_PATTERNS.map((pattern) => pattern.id)).toEqual([
      "M1", "M2", "M3",
      "Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q8", "Q9", "Q10",
      "C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9",
    ]);
    expect(DRIFT_PAGES.map(({ page, label }) => ({ page, label }))).toEqual([
      { page: "repositories", label: "Repositories" },
      { page: "apps", label: "Apps" },
      { page: "bots", label: "Bots" },
      { page: "members", label: "Members" },
      { page: "plan-usage", label: "Plan & Usage" },
      { page: "configuration", label: "Configuration" },
    ]);
    expect(DRIFT_THRESHOLDS).toEqual({
      maxHardPerPage: 0,
      maxTotalPerPage: 1,
      maxCoreAdminNoise: 2,
      targetCoreAdminNoise: 0,
    });
  });

  test("baseline noise fixture emits at most 22 findings, one per pattern id", () => {
    const baseline: UxSourceFile[] = [
      {
        file: "src/spa/pages/MembersPage.tsx",
        text: `members.planLabel members.reviewAttemptsLabel import { StatGrid, StatCard };\n`,
      },
      {
        file: "src/spa/pages/WorkspaceSettingsPage.tsx",
        text: `ReviewUsageCard WorkspaceConcurrencyCard WorkspaceCheckMinScoreCard\n`,
      },
      {
        file: "src/spa/pages/WorkspaceBillingCard.tsx",
        text: `workspace.billingPeriodNone workspace.billingManage workspace.billingCancel\n`,
      },
      {
        file: "src/spa/pages/SettingsPage.tsx",
        text: `<SelectItem value="preempt">preempt</SelectItem><SelectItem value="c">coalesce_wait</SelectItem> rapidPushDebounceMs\n`,
      },
      {
        file: "src/i18n/zh-CN.ts",
        text: `quotaNoLimit quotaSplitLabel quotaVersion quotaBasis billingCreditsAvailable billingCreditsBalance billingCreditsIncluded billingCreditsReserved nameSave concurrencySave checkMinScoreSave multiPushStrategySave rapidPushDebounceSave\n`,
      },
    ];
    const matches = matchCoreAdminNoise(baseline);
    expect(matches).toHaveLength(22);
    expect(new Set(matches.map(({ id }) => id)).size).toBe(22);
    expect(matchCoreAdminNoise(CLEAN_PAGES)).toEqual([]);
  });
});

describe("drift report and thresholds", () => {
  test("clean six-page fixture reports zero hard/soft/noise and no threshold violations", () => {
    const report = buildDriftReport(CLEAN_PAGES);
    expect(report).toEqual({
      pages: [
        { page: "repositories", hard: 0, soft: 0, total: 0 },
        { page: "apps", hard: 0, soft: 0, total: 0 },
        { page: "bots", hard: 0, soft: 0, total: 0 },
        { page: "members", hard: 0, soft: 0, total: 0 },
        { page: "plan-usage", hard: 0, soft: 0, total: 0 },
        { page: "configuration", hard: 0, soft: 0, total: 0 },
      ],
      coreAdminNoise: 0,
    });
    expect(driftThresholdViolations(report)).toEqual([]);
  });

  test("missing PageHeader and gate-rule findings are hard; total 1 per page is permitted", () => {
    const missingHeader = CLEAN_PAGES.map((source) =>
      source.file === "src/spa/pages/AppsPage.tsx"
        ? { file: source.file, text: `export const P = () => <section />;\n` }
        : source,
    );
    const missingReport = buildDriftReport(missingHeader);
    expect(missingReport.pages.find(({ page }) => page === "apps")).toEqual({
      page: "apps",
      hard: 1,
      soft: 0,
      total: 1,
    });
    expect(driftThresholdViolations(missingReport)).toEqual(["apps: hard findings 1 > 0"]);

    const softOne = CLEAN_PAGES.map((source) =>
      source.file === "src/spa/pages/MembersPage.tsx"
        ? {
            file: source.file,
            text: `${PAGE_HEADER}export const P = () => <><PageHeader title="m" /><h2 className="font-medium text-base">Pending</h2></>;\n`,
          }
        : source,
    );
    expect(scanSoftDrift(softOne)).toEqual([
      {
        page: "members",
        file: "src/spa/pages/MembersPage.tsx",
        line: 2,
        pattern: "hand-spelled-heading",
        detail: "font-medium text-base",
      },
    ]);
    const softReport = buildDriftReport(softOne);
    expect(softReport.pages.find(({ page }) => page === "members")).toEqual({
      page: "members",
      hard: 0,
      soft: 1,
      total: 1,
    });
    expect(driftThresholdViolations(softReport)).toEqual([]);

    const softTwo = softOne.map((source) =>
      source.file === "src/spa/pages/MembersPage.tsx"
        ? {
            file: source.file,
            text: `${PAGE_HEADER}export const P = () => <><PageHeader title="m" /><h2 className="font-medium text-base">Pending</h2><h3 className="text-lg font-semibold">Other</h3></>;\n`,
          }
        : source,
    );
    expect(driftThresholdViolations(buildDriftReport(softTwo))).toEqual([
      "members: total drift 2 > 1",
    ]);
  });

  test("requires a rendered PageHeader, not an import or mention", () => {
    const importOnly = CLEAN_PAGES.map((source) =>
      source.file === "src/spa/pages/AppsPage.tsx"
        ? {
            file: source.file,
            text: `import { PageHeader } from "@/components/PageHeader";\nexport const P = () => <section />;\n`,
          }
        : source,
    );
    const importReport = buildDriftReport(importOnly);
    expect(importReport.pages.find(({ page }) => page === "apps")).toEqual({
      page: "apps",
      hard: 1,
      soft: 0,
      total: 1,
    });
    expect(driftThresholdViolations(importReport)).toEqual(["apps: hard findings 1 > 0"]);

    const mentionOnly = CLEAN_PAGES.map((source) =>
      source.file === "src/spa/pages/AppsPage.tsx"
        ? {
            file: source.file,
            text: `// PageHeader commentary\nconst label = "PageHeader";\nexport const P = () => <section />;\n`,
          }
        : source,
    );
    expect(buildDriftReport(mentionOnly).pages.find(({ page }) => page === "apps")).toEqual({
      page: "apps",
      hard: 1,
      soft: 0,
      total: 1,
    });
  });

  test("core admin noise gate allows 2 and rejects 3 or more", () => {
    const reportOf = (coreAdminNoise: number): DriftReport => ({
      pages: DRIFT_PAGES.map(({ page }) => ({ page, hard: 0, soft: 0, total: 0 })),
      coreAdminNoise,
    });
    expect(driftThresholdViolations(reportOf(2))).toEqual([]);
    expect(driftThresholdViolations(reportOf(3))).toEqual(["core admin noise 3 > 2"]);
  });
});
