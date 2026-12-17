/**
 * why: Fixture tests for the static UX grammar rules and drift report
 * (`src/design-system/ux-rules.ts`). Every case is proved from synthetic source
 * text; the pure scanners never execute SPA code or touch the filesystem.
 */
import { describe, expect, test } from "bun:test";

import {
  BANNED_TENANT_COPY_PATTERNS,
  DRIFT_PAGES,
  LIST_PAGE_ROOTS,
  UX_CONFIG_OWNERSHIP,
  buildDriftReport,
  driftThresholdViolations,
  matchCoreAdminNoise,
  scanConfigOwnership,
  scanListPageMetricBand,
  scanRawEnumOptions,
  scanRetiredPrimitives,
  scanSaveLabels,
  scanSoftDrift,
  scanStaleTenantCopy,
  scanTableGroupCounts,
  scanUnitInCells,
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

  test("accepts corrected tenant files", () => {
    const files: UxSourceFile[] = [
      { file: "src/spa/pages/SettingsPage.tsx", text: `const path = "/api/targets/defaults";\n` },
      { file: "src/spa/pages/WorkspaceSettingsPage.tsx", text: `const rows = [];\n` },
      { file: "src/dashboard/index.ts", text: `const path = "/api/targets/defaults";\n` },
    ];
    expect(scanConfigOwnership(files).findings).toEqual([]);
  });

  test("rejects every forbidden token and removed route declared in the config ownership table", () => {
    for (const row of UX_CONFIG_OWNERSHIP) {
      for (const file of row.forbiddenFiles) {
        const text = `const forbidden = ${JSON.stringify(row.tokens[0])};\n`;
        const findings = scanConfigOwnership([{ file, text }]).findings;
        expect(findings.map(({ key, file: hit }) => ({ key, file: hit }))).toContainEqual({
          key: row.key,
          file,
        });
      }
      for (const path of row.forbiddenPaths) {
        const text = `const route = ${JSON.stringify(path)};\n`;
        const findings = scanConfigOwnership([{ file: "src/dashboard/index.ts", text }]).findings;
        expect(findings.some(({ key, file }) => key === row.key && file === "src/dashboard/index.ts")).toBe(true);
      }
    }
  });
});

describe("table group count rule", () => {
  test("rejects colSpan group headers with justify-between and an inline count", () => {
    const report = scanTableGroupCounts([
      {
        file: "src/spa/pages/BotsPage.tsx",
        text: `export const P = () => (
  <TableRow>
    <TableCell
      colSpan={columns.length}
      className="border-b whitespace-normal"
    >
      <div className="flex items-start justify-between gap-3">
        <span>{group.title}</span>
        <span>{group.rows.length}</span>
      </div>
    </TableCell>
  </TableRow>
);\n`,
      },
    ]);
    expect(report.checkedFiles).toBe(1);
    expect(report.findings).toEqual([
      {
        rule: "table-group-count",
        file: "src/spa/pages/BotsPage.tsx",
        line: 3,
        key: "group.rows.length",
        message:
          "colSpan group header uses justify-between with count group.rows.length; inline the count beside the title with TableGroupRow",
      },
    ]);
  });

  test("accepts inline TableGroupRow counts, non-colSpan rows, and comment mentions", () => {
    const files: UxSourceFile[] = [
      {
        file: "src/spa/pages/BotsPage.tsx",
        text: `export const P = () => (
  <TableGroupRow colSpan={columns.length} title={group.title} count={group.rows.length} />
);\n`,
      },
      {
        file: "src/spa/pages/AppsPage.tsx",
        text: `export const P = () => (
  <TableCell className="flex justify-between">
    <span>{rows.length}</span>
  </TableCell>
);\n`,
      },
      {
        file: "src/spa/pages/MembersPage.tsx",
        text: `// <TableCell colSpan={3}><div className="justify-between">{rows.length}</div></TableCell>
export const P = () => <section />;\n`,
      },
    ];
    expect(scanTableGroupCounts(files).findings).toEqual([]);
  });
});

describe("unit in cell rule", () => {
  const dictionary: UxSourceFile = {
    file: "src/i18n/en.ts",
    text: `export const en = {
  credits: { usedThisMonthColumn: "Used this month (Credits)" },
  workspace: { billingLedgerHeading: "Recent Credit activity (Credits)" },
};\n`,
  };

  test("rejects a Credits-suffixed formatter cell under a (Credits) heading", () => {
    const report = scanUnitInCells([
      dictionary,
      {
        file: "src/spa/pages/AppDetailPage.tsx",
        text: `export const P = () => (
  <div>
    <div className="grid">
      <span>{t(locale, "credits.usedThisMonthColumn")}</span>
    </div>
    <ul>
      {chain.map((row) => (
        <li key={row.bot_id}>
          <span>{formatCredits(row.month_used_rp, rpPerCredit)}</span>
        </li>
      ))}
    </ul>
  </div>
);\n`,
      },
    ]);
    expect(report.checkedFiles).toBe(1);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      rule: "unit-in-cell",
      file: "src/spa/pages/AppDetailPage.tsx",
      line: 9,
      key: "credits.usedThisMonthColumn",
    });
    expect(report.findings[0]?.message).toContain("formatCredits");
  });

  test("accepts pure numeric cells, single metric-band figures, stripped results and unrelated formatters", () => {
    const files: UxSourceFile[] = [
      dictionary,
      {
        file: "src/spa/pages/AppDetailPage.tsx",
        text: `export const P = () => (
  <div>
    <span>{t(locale, "credits.usedThisMonthColumn")}</span>
    <ul>
      {chain.map((row) => (
        <li key={row.bot_id}>
          <span>{creditAmount(row.month_used_rp, rpPerCredit)}</span>
        </li>
      ))}
    </ul>
    <PageHeader metrics={<MetricBand metrics={[{ key: "spend", value: formatCredits(total, rate) }]} />} />
  </div>
);\n`,
      },
      {
        file: "src/spa/pages/BotDetailPage.tsx",
        text: `export const P = () => (
  <ul>
    <li><span>{formatCredits(row.month_used_rp, rpPerCredit)}</span></li>
  </ul>
);\n`,
      },
      {
        file: "src/spa/pages/WorkspacePlanUsage.tsx",
        text: `export const P = () => (
  <div>
    <p>{t(locale, "workspace.billingLedgerHeading")}</p>
    <ul>
      <li>
        <span>
          {(() => {
            const signedLabel = formatSignedCreditMicros(row.amountMicros);
            const signedAmount = signedLabel.slice(0, -" Credits".length);
            return signedAmount;
          })()}
        </span>
      </li>
    </ul>
  </div>
);\n`,
      },
      {
        file: "src/spa/pages/BotSettingsPage.tsx",
        text: `export const P = () => (
  <ul>
    <li><span>{formatCredits(row.monthlyRp, rpPerCredit)}</span></li>
  </ul>
);\n`,
      },
    ];
    expect(scanUnitInCells(files).findings).toEqual([]);
  });

  test("does not flag an independent unit-bearing list after a headed section", () => {
    const report = scanUnitInCells([
      dictionary,
      {
        file: "src/spa/pages/WorkspacePlanUsage.tsx",
        text: `export const P = () => (
  <>
    <section>
      {t(locale, "workspace.billingLedgerHeading")}
      <ul><li>{amount}</li></ul>
    </section>
    <ul><li>{formatCredits(total, rate)}</li></ul>
  </>
);\n`,
      },
    ]);
    expect(report.findings).toEqual([]);
  });

  test("flags an unstripped formatter adjacent to a stripped one in a headed cell", () => {
    const report = scanUnitInCells([
      dictionary,
      {
        file: "src/spa/pages/BotsPage.tsx",
        text: `export const P = () => (
  <div>
    <span>{t(locale, "credits.usedThisMonthColumn")}</span>
    <ul>
      <li>
        <span>{formatCredits(a, rate)} {formatCredits(b, rate).slice(0, -" Credits".length)}</span>
      </li>
    </ul>
  </div>
);\n`,
      },
    ]);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      rule: "unit-in-cell",
      file: "src/spa/pages/BotsPage.tsx",
      line: 6,
      key: "credits.usedThisMonthColumn",
    });
    expect(report.findings[0]?.message).toContain("formatCredits");

    const reversed = scanUnitInCells([
      dictionary,
      {
        file: "src/spa/pages/AppsPage.tsx",
        text: `export const P = () => (
  <div>
    <span>{t(locale, "credits.usedThisMonthColumn")}</span>
    <ul>
      <li>
        <span>{formatCredits(b, rate).slice(0, -" Credits".length)}</span>
        <span>{formatCredits(a, rate)}</span>
      </li>
    </ul>
  </div>
);\n`,
      },
    ]);
    expect(reversed.findings).toHaveLength(1);
    expect(reversed.findings[0]).toMatchObject({
      rule: "unit-in-cell",
      file: "src/spa/pages/AppsPage.tsx",
      line: 7,
      key: "credits.usedThisMonthColumn",
    });
  });

  test("flags a column definition cell that formats Credits under a unit-headed header", () => {
    const report = scanUnitInCells([
      dictionary,
      {
        file: "src/spa/pages/BotsPage.tsx",
        text: `const columns = [
  {
    header: t(locale, "credits.usedThisMonthColumn"),
    align: "right",
    cell: (bot) => <span className="tabular-nums">{formatCredits(bot.month_used_rp, rpPerCredit)}</span>,
  },
];\n`,
      },
    ]);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      rule: "unit-in-cell",
      file: "src/spa/pages/BotsPage.tsx",
      line: 5,
      key: "credits.usedThisMonthColumn",
    });
    expect(report.findings[0]?.message).toContain("formatCredits");
  });

  test("accepts column definitions that render pure amounts without a Credits formatter", () => {
    const report = scanUnitInCells([
      dictionary,
      {
        file: "src/spa/pages/BotsPage.tsx",
        text: `const columns = [
  {
    header: t(locale, "credits.usedThisMonthColumn"),
    cell: (bot) => <span>{usageCeilingDisplay(locale, { used_rp: bot.month_used_rp })}</span>,
  },
  {
    header: t(locale, "credits.usedThisMonthColumn"),
    cell: (bot) => <span>{creditAmount(bot.month_used_rp, rpPerCredit)}</span>,
  },
];\n`,
      },
    ]);
    expect(report.findings).toEqual([]);
  });

  test("flags a ledger heading whose renderItem or data-slot row renders an unstripped Credits formatter", () => {
    const report = scanUnitInCells([
      dictionary,
      {
        file: "src/spa/pages/WorkspacePlanUsage.tsx",
        text: `export const Records = () => (
  <section>
    <p>{t(locale, "workspace.billingLedgerHeading")}</p>
    <LedgerList locale={locale} />
  </section>
);
function LedgerList({ locale }: { locale: Locale }) {
  return (
    <LongListPagination
      renderItem={(row) => {
        const signedLabel = formatSignedCreditMicros(row.amountMicros);
        return <div data-slot="ledger-row">{signedLabel}</div>;
      }}
    />
  );
}\n`,
      },
    ]);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      rule: "unit-in-cell",
      file: "src/spa/pages/WorkspacePlanUsage.tsx",
      line: 11,
      key: "workspace.billingLedgerHeading",
    });
    expect(report.findings[0]?.message).toContain("formatSignedCreditMicros");

    const direct = scanUnitInCells([
      dictionary,
      {
        file: "src/spa/pages/WorkspacePlanUsage.tsx",
        text: `export const P = () => (
  <section>
    <p>{t(locale, "workspace.billingLedgerHeading")}</p>
    <div data-slot="ledger-row">{formatSignedCreditMicros(row.amountMicros)}</div>
  </section>
);\n`,
      },
    ]);
    expect(direct.findings).toHaveLength(1);
    expect(direct.findings[0]).toMatchObject({
      rule: "unit-in-cell",
      file: "src/spa/pages/WorkspacePlanUsage.tsx",
      line: 4,
      key: "workspace.billingLedgerHeading",
    });
  });

  test("accepts the shipped pure signed ledger amount with sr-only Credits label and independent figures", () => {
    const report = scanUnitInCells([
      dictionary,
      {
        file: "src/spa/pages/WorkspacePlanUsage.tsx",
        text: `export const Records = () => (
  <section>
    <p>{t(locale, "workspace.billingLedgerHeading")}</p>
    <LedgerList locale={locale} />
  </section>
);
function LedgerList({ locale }: { locale: Locale }) {
  return (
    <LongListPagination
      renderItem={(row) => {
        const signedLabel = formatSignedCreditMicros(row.amountMicros);
        const signedAmount = signedLabel.slice(0, -" Credits".length);
        return (
          <div data-slot="ledger-row">
            <span aria-hidden="true">{signedAmount}</span>
            <span className="sr-only">{signedLabel}</span>
          </div>
        );
      }}
    />
  );
}
function Summary() {
  return <p>{formatCredits(total, rate)}</p>;
}\n`,
      },
    ]);
    expect(report.findings).toEqual([]);
  });

  test("flags an unstripped Credits formatter in a component table body", () => {
    const report = scanUnitInCells([
      dictionary,
      {
        file: "src/spa/pages/BotsPage.tsx",
        text: `export const P = () => (
  <Table>
    <TableHeader>
      <TableRow>
        <TableHead>{t(locale, "credits.usedThisMonthColumn")}</TableHead>
      </TableRow>
    </TableHeader>
    <TableBody>
      <TableRow>
        <TableCell>{formatCredits(bot.month_used_rp, rpPerCredit)}</TableCell>
      </TableRow>
    </TableBody>
  </Table>
);\n`,
      },
    ]);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      rule: "unit-in-cell",
      file: "src/spa/pages/BotsPage.tsx",
      line: 10,
      key: "credits.usedThisMonthColumn",
    });

    const headedBefore = scanUnitInCells([
      dictionary,
      {
        file: "src/spa/pages/BotsPage.tsx",
        text: `export const P = () => (
  <>
    <p>{t(locale, "credits.usedThisMonthColumn")}</p>
    <Table>
      <TableBody>
        <TableRow>
          <TableCell>{formatCredits(bot.month_used_rp, rpPerCredit)}</TableCell>
        </TableRow>
      </TableBody>
    </Table>
  </>
);\n`,
      },
    ]);
    expect(headedBefore.findings).toHaveLength(1);
    expect(headedBefore.findings[0]).toMatchObject({ line: 7 });
  });

  test("accepts clean component tables and independent unit-bearing figures", () => {
    const report = scanUnitInCells([
      dictionary,
      {
        file: "src/spa/pages/BotsPage.tsx",
        text: `export const P = () => (
  <>
    <Table>
      <TableBody>
        <TableRow>
          <TableCell>{t(locale, "credits.usedThisMonthColumn")}</TableCell>
          <TableCell>{creditAmount(bot.month_used_rp, rpPerCredit)}</TableCell>
        </TableRow>
      </TableBody>
    </Table>
    <Table>
      <TableBody>
        <TableRow>
          <TableCell>{t(locale, "credits.usedThisMonthColumn")}</TableCell>
          <TableCell>{usageCeilingDisplay(locale, { used_rp: bot.month_used_rp })}</TableCell>
        </TableRow>
      </TableBody>
    </Table>
    <Table>
      <TableBody>
        <TableRow>
          <TableCell>{formatCredits(total, rate)}</TableCell>
        </TableRow>
      </TableBody>
    </Table>
    <p>{formatCredits(otherTotal, rate)}</p>
  </>
);\n`,
      },
    ]);
    expect(report.findings).toEqual([]);
  });

  test("keeps an App detail metric band clean under a unit-headed chain header", () => {
    const report = scanUnitInCells([
      dictionary,
      {
        file: "src/spa/pages/AppDetailPage.tsx",
        text: `export const P = () => (
  <div>
    <div className="grid">
      <span>{t(locale, "credits.usedThisMonthColumn")}</span>
    </div>
    <ul>
      <li><span>{creditAmount(row.month_used_rp, rpPerCredit)}</span></li>
    </ul>
    <PageHeader metrics={<MetricBand metrics={[{ key: "spend", value: formatCredits(total, rate) }]} />} />
  </div>
);\n`,
      },
    ]);
    expect(report.findings).toEqual([]);
  });
});

describe("list page metric band rule", () => {
  test("rejects MetricBand in every list-page root", () => {
    const files: UxSourceFile[] = LIST_PAGE_ROOTS.map((file) => ({
      file,
      text: `export const P = () => <><PageHeader title="x" metrics={<MetricBand metrics={[]} />} /></>;\n`,
    }));
    const report = scanListPageMetricBand(files);
    expect(report.checkedFiles).toBe(4);
    expect(report.findings.map(({ rule, file, line, key }) => ({ rule, file, line, key }))).toEqual(
      [...LIST_PAGE_ROOTS]
        .sort()
        .map((file) => ({ rule: "list-page-metric-band", file, line: 1, key: "MetricBand" })),
    );
  });

  test("accepts detail-page MetricBand and plain list pages without one", () => {
    const files: UxSourceFile[] = [
      {
        file: "src/spa/pages/AppDetailPage.tsx",
        text: `export const P = () => <MetricBand metrics={[]} />;\n`,
      },
      {
        file: "src/spa/pages/BotsPage.tsx",
        text: `// <MetricBand />\nexport const P = () => <section />;\n`,
      },
      {
        file: "src/spa/pages/BotDetailPage.tsx",
        text: `export const P = () => <MetricBand metrics={[]} />;\n`,
      },
    ];
    expect(scanListPageMetricBand(files).findings).toEqual([]);
  });
});

describe("stale tenant copy rule", () => {
  test("rejects stale shared-bot and own-GitHub-App copy in top-level dictionaries", () => {
    const files: UxSourceFile[] = [
      {
        file: "src/i18n/zh-CN.ts",
        text: `export const zhCN = {
  apps: { bots: { emptyMineDescription: "共享机器人仍在「全部」下。" } },
  workspace: { usageNotDesignatedHint: "在此之前，由你自有的 GitHub App 审查你的拉取请求。" },
  targets: { addDialog: { sharedBotNotInPlan: "未能在此共享机器人上创建该仓库目标。本工作区的方案（{plan}）不包含共享机器人。请使用本工作区拥有的 GitHub App，或将工作区升级到包含共享机器人的方案。" } },
};\n`,
      },
      {
        file: "src/i18n/en.ts",
        text: `export const en = {
  apps: { bots: { emptyMineDescription: "Shared bots stay under All." } },
  targets: { addDialog: { sharedBotNotInPlan: "Use a GitHub App this workspace owns, or move the workspace." } },
  workspace: { usageNotDesignatedHint: "until then your own GitHub Apps review your pull requests." },
  settings: { reviewHint: "then your own GitHub App review runs." },
};\n`,
      },
    ];
    const report = scanStaleTenantCopy(files);
    expect(report.checkedFiles).toBe(2);
    expect(report.findings.map(({ rule, file, key }) => ({ rule, file, key }))).toEqual([
      { rule: "stale-tenant-copy", file: "src/i18n/en.ts", key: "apps.bots.emptyMineDescription" },
      { rule: "stale-tenant-copy", file: "src/i18n/en.ts", key: "targets.addDialog.sharedBotNotInPlan" },
      { rule: "stale-tenant-copy", file: "src/i18n/en.ts", key: "workspace.usageNotDesignatedHint" },
      { rule: "stale-tenant-copy", file: "src/i18n/en.ts", key: "settings.reviewHint" },
      { rule: "stale-tenant-copy", file: "src/i18n/zh-CN.ts", key: "apps.bots.emptyMineDescription" },
      { rule: "stale-tenant-copy", file: "src/i18n/zh-CN.ts", key: "workspace.usageNotDesignatedHint" },
      { rule: "stale-tenant-copy", file: "src/i18n/zh-CN.ts", key: "targets.addDialog.sharedBotNotInPlan" },
    ]);
    expect(
      report.findings.find(
        ({ file, key }) => file === "src/i18n/zh-CN.ts" && key === "targets.addDialog.sharedBotNotInPlan",
      )?.message,
    ).toContain("请使用本工作区拥有的 GitHub App");
  });

  test("every exported banned pattern is detected once per key/value", () => {
    for (const pattern of BANNED_TENANT_COPY_PATTERNS) {
      const report = scanStaleTenantCopy([
        { file: "src/i18n/en.ts", text: `export const en = { copy: ${JSON.stringify(pattern)} };\n` },
      ]);
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]?.line).toBe(1);
    }
  });

  test("accepts corrected copy, generic zh-CN Bot, and the create-an-App instruction", () => {
    const files: UxSourceFile[] = [
      {
        file: "src/i18n/zh-CN.ts",
        text: `export const zhCN = {
  apps: { stepBots: "选择 Bot", heading: "应用" },
  workspace: { usageNotDesignatedHint: "在此之前无法使用共享机器人审查。" },
};\n`,
      },
      {
        file: "src/i18n/en.ts",
        text: `export const en = {
  apps: { noAppsDescription: "Install the platform App or create your own GitHub App on the Apps page first." },
  workspace: { usageNotInPlanHint: "Move to a plan that includes it to see it here." },
};\n`,
      },
    ];
    expect(scanStaleTenantCopy(files).findings).toEqual([]);
  });
});

describe("new ux rules determinism and drift wiring", () => {
  test("repeated and shuffled inputs match and new page rules count as hard drift", () => {
    const bots: UxSourceFile = {
      file: "src/spa/pages/BotsPage.tsx",
      text: `${PAGE_HEADER}export const P = () => (
  <>
    <PageHeader title="b" metrics={<MetricBand metrics={[]} />} />
    <TableCell colSpan={columns.length}>
      <div className="flex justify-between"><span>{group.rows.length}</span></div>
    </TableCell>
    <span>{t(locale, "credits.usedThisMonthColumn")}</span>
    <ul><li><span>{formatCredits(row.month_used_rp, rpPerCredit)}</span></li></ul>
  </>
);\n`,
    };
    const files: UxSourceFile[] = [
      ...CLEAN_PAGES.map((source) => (source.file === bots.file ? bots : source)),
      {
        file: "src/i18n/en.ts",
        text: `export const en = {
  credits: { usedThisMonthColumn: "Used this month (Credits)" },
  apps: { bots: { emptyMineDescription: "Shared bots stay under All." } },
};\n`,
      },
    ];
    const run = (sources: readonly UxSourceFile[]) => ({
      table: scanTableGroupCounts(sources),
      unit: scanUnitInCells(sources),
      band: scanListPageMetricBand(sources),
      stale: scanStaleTenantCopy(sources),
      drift: buildDriftReport(sources),
    });
    const first = run(files);
    expect(run([...files].reverse())).toEqual(first);
    expect(run(files)).toEqual(first);
    expect(first.table.findings).toHaveLength(1);
    expect(first.unit.findings).toHaveLength(1);
    expect(first.band.findings).toHaveLength(1);
    expect(first.stale.findings).toHaveLength(1);
    expect(first.drift.pages.find(({ page }) => page === "bots")).toEqual({
      page: "bots",
      hard: 3,
      soft: 0,
      total: 3,
    });
  });
});

describe("determinism, deduplication and baseline noise", () => {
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
