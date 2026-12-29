import { describe, expect, test } from "bun:test";

import { scanSingleSourceSizing, type UxSourceFile } from "../../src/design-system/ux-rules";

const source = (file: string, text: string): UxSourceFile => ({ file, text });

describe("single-source sizing rule", () => {
  test("detects h-7.5 overrides in SPA and design-system files", () => {
    const report = scanSingleSourceSizing([
      source("src/spa/pages/BotsPage.tsx", '<Button className="h-7.5" />'),
      source("src/spa/components/Foo.tsx", 'className={cn("w-4 h-7.5 rounded-md")}'),
      source("src/design-system/primitives/button.tsx", 'className="h-7.5"'),
    ]);
    expect(report.findings.map((f) => [f.file, f.key])).toEqual([
      ["src/design-system/primitives/button.tsx", "h-7.5"],
      ["src/spa/components/Foo.tsx", "h-7.5"],
      ["src/spa/pages/BotsPage.tsx", "h-7.5"],
    ]);
  });

  test("detects hardcoded h-9, h-10 and text-sm in the core DS primitives", () => {
    const report = scanSingleSourceSizing([
      source("src/design-system/primitives/button.tsx", 'className="h-10 text-sm"'),
      source("src/design-system/primitives/table.tsx", 'className="h-9"'),
      source("src/design-system/patterns/status-badge.tsx", 'className="md:text-sm"'),
    ]);
    expect(report.findings.map((f) => [f.file, f.key])).toEqual([
      ["src/design-system/patterns/status-badge.tsx", "md:text-sm"],
      ["src/design-system/primitives/button.tsx", "h-10"],
      ["src/design-system/primitives/button.tsx", "text-sm"],
      ["src/design-system/primitives/table.tsx", "h-9"],
    ]);
  });

  test("allows token-based classes, file: pseudo-classes, comments and non-core avatars", () => {
    const report = scanSingleSourceSizing([
      source(
        "src/design-system/primitives/input.tsx",
        '// h-10 text-sm h-7.5 in a comment\nclassName="h-(--control-h-md) file:text-sm rounded-(--radius-control)"',
      ),
      source("src/spa/components/AppInstallIdentity.tsx", 'className="h-10 w-10 rounded-full"'),
      source("src/spa/pages/SettingsPage.tsx", 'className="h-(--control-h-md) rounded-(--radius-control)"'),
    ]);
    expect(report.findings).toEqual([]);
    expect(report.checkedFiles).toBe(3);
  });
});
