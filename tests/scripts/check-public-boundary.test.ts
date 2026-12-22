import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOUNDARY_RULES,
  checkPublicBoundary,
  isSkippedPath,
  scanContent,
} from "../../scripts/check-public-boundary";

const REPO_ROOT = join(import.meta.dir, "..", "..");

describe("public boundary rules", () => {
  test("every banned identifier family is caught", () => {
    const cases: Array<[string, string]> = [
      ["private repository name", "see mstar-payment-gateway for details"],
      ["private repository name", "mstar-product-site owns the landing page"],
      ["private repository name", "mstar-ops-alert consumer"],
      ["private repository name", "mstar-ops-console ui"],
      ["private Cloudflare account id", "account f68fcd78e7c5c10f0466788bb9e85b8e"],
      ["private Cloudflare account id", "stale accountTag 9dee30da5bcc25895788d8e4f71fe46d"],
      ["personal identifier", "Bohao's account"],
      ["personal identifier", "mail tech@btang"],
      ["private subdomain", "https://mstar-inspector.silent-dew-2478.workers.dev/healthz"],
      ["private subdomain", "https://mstar-inspector.42ch.dev/healthz"],
      ["private monitoring identifier", "OPS_CONSOLE_SIGNAL_URL"],
      ["private monitoring identifier", "token mos_test_123"],
      ["private monitoring identifier", 'error_class: "billing-failed", type AlertEventV2'],
      ["private monitoring console reference", "the Ops Console labels this"],
      ["private monitoring console reference", "ops-console recurrence"],
    ];
    for (const [rule, text] of cases) {
      const findings = scanContent("docs/example.md", text);
      expect(findings.some((finding) => finding.rule === rule), `${rule}: ${text}`).toBe(true);
    }
  });

  test("clean public text and generic vendor-neutral names pass", () => {
    const text = [
      "https://inspector.mstar.page/healthz",
      "BILLING_HANDOFF_URL and ALERT_WEBHOOK_URL stay generic",
      "provider-usage mentions stripe and paddleocr as provider names",
      "the admin console renders the runtime page",
    ].join("\n");
    expect(scanContent("docs/example.md", text)).toEqual([]);
  });

  test("legacy signal configuration names are caught everywhere (no temporary allowlist)", () => {
    for (const [path, text] of [
      ["src/worker/env.ts", "  OPS_CONSOLE_SIGNAL_URL?: string;\n  OPS_CONSOLE_SIGNAL_TOKEN?: string;"],
      [".github/workflows/deploy.yml", "Write OPS_CONSOLE_SIGNAL_* secrets"],
      ["docs/deploy.md", "OPS_CONSOLE_SIGNAL_TOKEN"],
      ["README.md", "OPS_CONSOLE_SIGNAL_URL"],
    ] as const) {
      expect(scanContent(path, text).length, `${path}: ${text}`).toBeGreaterThan(0);
    }
  });

  test("the public style adjective in the charts note is the one allowed phrase", () => {
    const path = ".agents/knowledge/best-practices/spa-hand-rolled-svg-charts.md";
    expect(scanContent(path, "DESIGN.md's ops-console aesthetic favors plain geometry.")).toEqual([]);
    expect(scanContent(path, "the ops-console recurrence").length).toBeGreaterThan(0);
    expect(scanContent("DESIGN.md", "Bold Signal-Cyan ops-console design system")).toEqual([]);
  });

  test("the audit wire prefix is allowed only in exact contract files", () => {
    const tsPaths = ["src/worker/ops-commercial.ts", "tests/worker/ops-commercial.test.ts"] as const;
    const docPaths = [
      "docs/specs/architecture/billing-and-credits.md",
      "docs/specs/architecture/operator-admin-surface.md",
      ".agents/adr/implemented/architecture/2026-12-21-signed-ops-control-plane.md",
      ".changes/archive/1.9.0/commercial-catalog-control-plane.md",
      "CHANGELOG.md",
      "CHANGELOG_CN.md",
    ] as const;
    for (const path of tsPaths) {
      expect(scanContent(path, 'const OPS_ACTOR_PREFIX = "ops-console";'), path).toEqual([]);
      expect(scanContent(path, 'const value = "mstar-ops-console";').length, path).toBeGreaterThan(0);
    }
    for (const path of docPaths) {
      expect(scanContent(path, "`ops-console:<actor>`"), path).toEqual([]);
      expect(scanContent(path, "`mstar-ops-console:<actor>`").length, path).toBeGreaterThan(0);
    }
    for (const path of [
      "src/worker/other.ts",
      "tests/worker/other.test.ts",
      "docs/example.md",
      "src/worker/ops-commercial.ts.bak",
    ]) {
      expect(scanContent(path, 'const OPS_ACTOR_PREFIX = "ops-console";').length, path).toBeGreaterThan(0);
      expect(scanContent(path, "`ops-console:<actor>`").length, path).toBeGreaterThan(0);
    }
    expect(scanContent(tsPaths[0], "Ops Console").length).toBeGreaterThan(0);
  });

  test("generated paths and the guard itself are skipped", () => {
    expect(isSkippedPath("foo.generated.ts")).toBe(true);
    expect(isSkippedPath("scripts/provider-catalog/generated/catalog.ts")).toBe(true);
    expect(isSkippedPath("scripts/check-public-boundary.ts")).toBe(true);
    expect(isSkippedPath("tests/scripts/check-public-boundary.test.ts")).toBe(true);
    expect(isSkippedPath("docs/deploy.md")).toBe(false);
    expect(scanContent("foo.generated.ts", "mstar-payment-gateway")).toEqual([]);
  });

  test("rules cover the private families named in the boundary spec", () => {
    const names = BOUNDARY_RULES.map((rule) => rule.name);
    expect(names).toContain("private repository name");
    expect(names).toContain("private Cloudflare account id");
    expect(names).toContain("personal identifier");
    expect(names).toContain("private subdomain");
    expect(names).toContain("private monitoring identifier");
    expect(names).toContain("private monitoring console reference");
  });
});

describe("checkPublicBoundary over a git checkout", () => {
  test("scans tracked files, ignores untracked and binary files, and reports line numbers", () => {
    const dir = mkdtempSync(join(tmpdir(), "public-boundary-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      writeFileSync(join(dir, "clean.md"), "inspector.mstar.page\n");
      writeFileSync(join(dir, "leak.md"), "line one\nhttps://mstar-inspector.42ch.dev/healthz\n");
      writeFileSync(join(dir, "untracked.md"), "mstar-payment-gateway\n");
      writeFileSync(join(dir, "binary.dat"), Buffer.from([0, 1, 2, 109, 111, 115, 95, 120]));
      writeFileSync(join(dir, "thing.generated.ts"), "mstar-product-site\n");
      execFileSync("git", ["add", "clean.md", "leak.md", "binary.dat", "thing.generated.ts"], { cwd: dir });

      const findings = checkPublicBoundary(dir);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        path: "leak.md",
        line: 2,
        rule: "private subdomain",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the repository's own tracked tree is clean", () => {
    expect(checkPublicBoundary(REPO_ROOT)).toEqual([]);
  });
});
