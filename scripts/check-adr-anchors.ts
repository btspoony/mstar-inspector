#!/usr/bin/env bun
/**
 * why: check-adr-anchors.ts — refuse an ADR anchor that no longer resolves.
 *
 * An ADR is a present-tense claim about the code, so its pointer must still
 * land. `mstar lint --type adr` checks structure only; a broken `path:line` or
 * `Spec:` heading stays invisible until a reader follows it.
 *
 * Usage:
 *   bun scripts/check-adr-anchors.ts [--root <dir>]   (default: cwd)
 *
 * Scope is the resolvable half of the anchor grammar
 * (`mstar-inspector/.mstar/iterations/*` — see AGENTS.md § ADR anchors):
 *
 * - every `Spec:` line names an existing file and, when it carries `§ <heading>`,
 *   a `##`/`###`/`####` heading in that file;
 * - every inline `path:line` (ranges and comma lists included) names an existing
 *   file with at least that many lines.
 *
 * Symbol anchors are deliberately not parsed: prose has no delimiter grammar,
 * and `rg <old-name> .agents/adr` already answers that question — the rename
 * duty in AGENTS.md owns it.
 *
 * Read-only, Bun built-ins only. Exits 0 when every anchor resolves; exits 1
 * printing `<adr-path>:<md-line>  <anchor>` per failure, sorted by adr and line.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const ADR_ROOT = join(".agents", "adr");
const EXTENSIONS = ["ts", "tsx", "js", "jsx", "mts", "cts", "sql", "md", "yml", "yaml", "json", "jsonc", "css", "html", "sh", "toml", "txt"];

// A repository-relative path (at least one slash, or a root file such as
// AGENTS.md) followed by one or more line numbers, hyphen or en-dash ranges and
// comma lists: `src/a.ts:392–403`, `src/a.ts:35,399–407`, `ci.yml:87`.
const PATH_LINE = new RegExp(
  `(?<![\\w./-])([\\w@.-]+(?:/[\\w@.-]+)*\\.(?:${EXTENSIONS.join("|")})):(\\d+(?:[-–,]\\d+)*)`,
  "g",
);
const HEADING = /^(#{2,4})\s+(.*)$/;
const SPEC = /^Spec:\s*(.+)$/;

interface Failure {
  adr: string;
  line: number;
  anchor: string;
}

interface AdrFile {
  path: string;
  lines: string[];
}

function walkAdrs(root: string): string[] {
  const found: string[] = [];
  const visit = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name.endsWith(".md")) found.push(full);
    }
  };
  visit(join(root, ADR_ROOT));
  return found.sort();
}

function readLines(path: string): string[] | null {
  try {
    const lines = readFileSync(path, "utf8").split("\n");
    if (lines.at(-1) === "") lines.pop();
    return lines;
  } catch {
    return null;
  }
}

function headings(lines: string[]): string[] {
  const found: string[] = [];
  for (const line of lines) {
    const label = HEADING.exec(line)?.[2];
    if (label !== undefined) found.push(label.trim());
  }
  return found;
}

/** Line count of a referenced file, or `null` when it does not exist. */
function lineCount(root: string, path: string): number | null {
  const lines = readLines(join(root, path));
  return lines === null ? null : lines.length;
}

// A heading may itself carry a comma (`7.7 Publication journal, complete
// payload …`), so only a comma followed by a spec path starts a new entry.
const SPEC_SEPARATOR = /,\s*(?=[\w./@-]+\.md\b)/;

function checkSpec(root: string, adr: AdrFile, line: number, value: string): Failure | null {
  for (const part of value.split(SPEC_SEPARATOR).map((item) => item.trim()).filter(Boolean)) {
    const [pathPart, ...headingParts] = part.split("§");
    const path = (pathPart ?? "").trim();
    const heading = headingParts.join("§").trim();
    const specLines = readLines(join(root, path));
    const anchor = part;
    if (specLines === null) return { adr: adr.path, line, anchor };
    if (heading && !headings(specLines).includes(heading)) return { adr: adr.path, line, anchor };
  }
  return null;
}

function checkPathLine(root: string, adr: AdrFile, line: number, path: string, numbers: string): Failure | null {
  const count = lineCount(root, path);
  if (count === null) return { adr: adr.path, line, anchor: `${path}:${numbers}` };
  const highest = Math.max(...numbers.split(/[-–,]/).map(Number));
  return count >= highest ? null : { adr: adr.path, line, anchor: `${path}:${numbers}` };
}

export function checkAnchors(root: string): Failure[] {
  const failures: Failure[] = [];
  for (const file of walkAdrs(root)) {
    const adrPath = relative(root, file).split(sep).join("/");
    const lines = readLines(file);
    if (lines === null) continue;
    const adr: AdrFile = { path: adrPath, lines };
    let fenced = false;
    lines.forEach((text, index) => {
      const line = index + 1;
      if (/^\s*(```|~~~)/.test(text)) {
        fenced = !fenced;
        return;
      }
      if (fenced) return;
      const spec = SPEC.exec(text)?.[1];
      if (spec !== undefined) {
        const failure = checkSpec(root, adr, line, spec);
        if (failure) failures.push(failure);
      }
      for (const [, path, numbers] of text.matchAll(PATH_LINE)) {
        if (path === undefined || numbers === undefined) continue;
        const failure = checkPathLine(root, adr, line, path, numbers);
        if (failure) failures.push(failure);
      }
    });
  }
  return failures;
}

function main(argv: string[]): number {
  const flag = argv.indexOf("--root");
  const root = resolve(flag === -1 ? "." : (argv[flag + 1] ?? "."));
  const failures = checkAnchors(root);
  for (const failure of failures) {
    console.log(`${failure.adr}:${failure.line}  ${failure.anchor}`);
  }
  return failures.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
