#!/usr/bin/env bun
/**
 * why: check-public-boundary.ts — refuse private identifiers in tracked files.
 *
 * This repository is public. Private repository names, Cloudflare account ids,
 * personal identities, account subdomains and private monitoring coupling names
 * must never enter `HEAD` (git history is not rewritten; HEAD is scrubbed).
 *
 * Usage:
 *   bun scripts/check-public-boundary.ts [--root <dir>]   (default: cwd)
 *
 * Scope is every tracked file (`git ls-files`): generated outputs, the
 * provider-catalog generated tree and binary files are skipped. A missing
 * git checkout or an unreadable tracked file fails closed (exit 1), never a
 * silent pass. The guard and its negative test are exempt because they must
 * name every banned pattern.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type BoundaryFinding = {
  path: string;
  line: number;
  rule: string;
  match: string;
};

export const BOUNDARY_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  {
    name: "private repository name",
    pattern: /mstar-(?:payment-gateway|ops-alert|ops-console|product-site)/i,
  },
  { name: "private Cloudflare account id", pattern: /f68fcd78|9dee30da/i },
  { name: "personal identifier", pattern: /Bohao|tech@btang/i },
  { name: "private subdomain", pattern: /silent-dew-2478|42ch\.dev/i },
  {
    name: "private monitoring identifier",
    pattern: /OPS_CONSOLE|AlertEventV2|\bmos_/i,
  },
  {
    name: "private monitoring console reference",
    pattern: /(?<!mstar-)\bops[- ]console\b/i,
  },
];

/**
 * Exact per-file phrase exceptions. The quoted/backticked audit entries are the
 * signed control-plane wire contract and its tests/docs, not a generic allowance.
 */
const ALLOWED_PHRASES: Readonly<Record<string, readonly string[]>> = {
  ".agents/knowledge/best-practices/spa-hand-rolled-svg-charts.md": ["ops-console aesthetic"],
  "DESIGN.md": ["ops-console design system"],
  "src/worker/ops-commercial.ts": ['"ops-console"'],
  "tests/worker/ops-commercial.test.ts": ['"ops-console"'],
  "docs/specs/architecture/billing-and-credits.md": ["`ops-console:<actor>`"],
  "docs/specs/architecture/operator-admin-surface.md": ["`ops-console:<actor>`"],
  ".agents/adr/implemented/architecture/2026-12-21-signed-ops-control-plane.md": ["`ops-console:<actor>`"],
  ".changes/archive/1.9.0/commercial-catalog-control-plane.md": ["`ops-console:<actor>`"],
  "CHANGELOG.md": ["`ops-console:<actor>`"],
  "CHANGELOG_CN.md": ["`ops-console:<actor>`"],
};

/** The guard and its negative test necessarily name every banned pattern. */
const GUARD_FILES: Readonly<Record<string, true>> = {
  "scripts/check-public-boundary.ts": true,
  "tests/scripts/check-public-boundary.test.ts": true,
};

export function isSkippedPath(path: string): boolean {
  return (
    GUARD_FILES[path] === true ||
    path.includes(".generated.") ||
    path.startsWith("scripts/provider-catalog/generated/")
  );
}

export function scanContent(path: string, content: string): BoundaryFinding[] {
  if (isSkippedPath(path)) return [];
  let text = content;
  for (const phrase of ALLOWED_PHRASES[path] ?? []) {
    text = text.split(phrase).join(" ".repeat(phrase.length));
  }
  const findings: BoundaryFinding[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    for (const rule of BOUNDARY_RULES) {
      const match = rule.pattern.exec(line);
      if (match !== null) {
        findings.push({ path, line: index + 1, rule: rule.name, match: match[0] });
      }
    }
  });
  return findings;
}

function listTrackedFiles(root: string): string[] {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  return out.split("\0").filter((path) => path !== "");
}

export function checkPublicBoundary(root: string): BoundaryFinding[] {
  const findings: BoundaryFinding[] = [];
  for (const path of listTrackedFiles(root)) {
    if (isSkippedPath(path)) continue;
    let buffer: Buffer;
    try {
      buffer = readFileSync(join(root, path));
    } catch (error) {
      throw new Error(`cannot read tracked file ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (buffer.includes(0)) continue;
    findings.push(...scanContent(path, buffer.toString("utf8")));
  }
  return findings.sort(
    (a, b) =>
      a.path.localeCompare(b.path) || a.line - b.line || a.rule.localeCompare(b.rule),
  );
}

function main(argv: string[]): number {
  const flag = argv.indexOf("--root");
  const root = resolve(flag === -1 ? "." : (argv[flag + 1] ?? "."));
  let findings: BoundaryFinding[];
  try {
    findings = checkPublicBoundary(root);
  } catch (error) {
    console.error(`public boundary: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  for (const finding of findings) {
    console.error(`${finding.path}:${finding.line}  ${finding.rule}: ${finding.match}`);
  }
  if (findings.length > 0) {
    console.error(`public boundary: ${findings.length} private identifier(s) found in tracked files`);
    return 1;
  }
  console.log("public boundary: no private identifiers in tracked files");
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
