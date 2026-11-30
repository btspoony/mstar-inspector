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
 * Scope is the resolvable half of the anchor grammar (AGENTS.md § ADR anchors):
 *
 * - every `Spec:` line names an existing spec file AND the `##`/`###`/`####`
 *   heading after `§`; a `Spec:` with no heading names no section and fails;
 * - every inline code span of the form `path:line` — one repository-relative
 *   path carrying at least one slash, followed by positive line numbers, ranges
 *   (`392–403`) or comma lists (`35,399–407`) — names an existing file with at
 *   least that many lines. Any extension, and none (`sandbox-image/Dockerfile`),
 *   counts: the grammar restricts neither.
 *
 * Symbol anchors are deliberately not parsed: prose has no delimiter grammar,
 * and `rg <old-name> .agents/adr` already answers that question — the rename
 * duty in AGENTS.md owns it.
 *
 * Read-only, Bun built-ins only. Fails closed: a missing or unreadable ADR tree
 * or record is a failure naming the path, never a silent pass. Exits 0 when
 * every anchor resolves; exits 1 printing one line per failure, sorted.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const ADR_ROOT = join(".agents", "adr");

// Any `name:numbers` run on a line, with the character before the name kept so
// a URL or an attribute can be excluded. Whether the name is an anchor at all is
// decided in `anchorKind`, because shape alone cannot tell `Dockerfile:3` (a
// root file) from `localhost:8787` (a host and a port).
const NAME_LINE = /(?<![\w./@-])([\w.@-]+(?:\/[\w.@-]+)*):(\d+(?:[-–,]\d+)*)/g;

/** A name is file-like when its last segment looks like a file name. */
function looksLikeFile(name: string): boolean {
  const last = name.split("/").pop() ?? name;
  // A dotted segment is a file whatever its case; otherwise an uppercase
  // initial (`Dockerfile`, `Makefile`, `AGENTS`) is the only file-like shape.
  return last.includes(".") || /^[A-Z]/.test(last);
}

/**
 * Whether a `name:numbers` run is an anchor, as one of three verdicts.
 *
 * - `anchor` — the name resolves to an existing file at the repository root or
 *   anywhere below it, in which case its lines are checked;
 * - `missing` — the name is file-like but resolves to nothing, which is a
 *   broken anchor rather than prose (`Dockerfile:999999`, `AGENTS.md:999999`);
 * - `prose` — anything else: `localhost:8787`, `12:30`, `kind: "shared-bot"`.
 */
function anchorKind(root: string, name: string): "anchor" | "missing" | "prose" {
  if (name.includes("/") || name.includes(".")) {
    return lineCount(root, name) === null ? "missing" : "anchor";
  }
  if (!looksLikeFile(name)) return "prose";
  return lineCount(root, name) === null ? "missing" : "anchor";
}
const HEADING = /^(#{2,4})\s+(.*)$/;
// The value is captured even when empty, so `Spec:` with nothing after it is a
// failure rather than a line that never matched.
const SPEC = /^Spec:(.*)$/;

// A heading may itself carry a comma (`7.7 Publication journal, complete
// payload …`), so only a comma followed by a spec path starts a new entry.
const SPEC_SEPARATOR = /,\s*(?=[\w./@-]+\.md\b)/;

interface Failure {
  adr: string;
  /** Markdown line of the ADR; absent for a whole-file or whole-tree failure. */
  line?: number;
  anchor: string;
}

interface AdrFile {
  path: string;
  lines: string[];
}

function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (error !== null && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return `${error.code}: ${message}`;
  }
  return `unknown error: ${message}`;
}

function walkAdrs(root: string, failures: Failure[]): string[] {
  const found: string[] = [];
  const dir = join(root, ADR_ROOT);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    failures.push({ adr: ADR_ROOT.split(sep).join("/"), anchor: `unreadable ADR directory (${reasonOf(error)})` });
    return found;
  }
  const visit = (current: string): void => {
    let children;
    try {
      children = readdirSync(current, { withFileTypes: true });
    } catch (error) {
      const label = relative(root, current).split(sep).join("/");
      failures.push({ adr: label, anchor: `unreadable ADR directory (${reasonOf(error)})` });
      return;
    }
    for (const entry of children) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name.endsWith(".md")) found.push(full);
    }
  };
  visit(dir);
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

function checkSpec(root: string, adr: AdrFile, line: number, value: string): Failure[] {
  const failures: Failure[] = [];
  if (value.trim() === "") return [{ adr: adr.path, line, anchor: "Spec:" }];
  for (const part of value.split(SPEC_SEPARATOR).map((item) => item.trim()).filter(Boolean)) {
    const [pathPart, ...headingParts] = part.split("§");
    const path = (pathPart ?? "").trim();
    const heading = headingParts.join("§").trim();
    // Both halves are required: a `Spec:` that names no section names no
    // resolvable anchor, and an empty trailing `§` is the same omission.
    if (path === "" || heading === "") {
      failures.push({ adr: adr.path, line, anchor: part });
      continue;
    }
    const specLines = readLines(join(root, path));
    if (specLines === null || !headings(specLines).includes(heading)) {
      failures.push({ adr: adr.path, line, anchor: part });
    }
  }
  return failures;
}

function checkPathLine(root: string, adr: AdrFile, line: number, path: string, numbers: string): Failure | null {
  const anchor = `${path}:${numbers}`;
  // Every number and both endpoints of every range must address a real line:
  // `0,1` and `0–1` name line 0 even though 1 exists.
  const cited = numbers.split(/[-–,]/).map(Number);
  if (cited.some((n) => !Number.isInteger(n) || n < 1)) return { adr: adr.path, line, anchor };
  const count = lineCount(root, path);
  if (count === null) return { adr: adr.path, line, anchor };
  const highest = Math.max(...cited);
  return count >= highest ? null : { adr: adr.path, line, anchor };
}

export function checkAnchors(root: string): Failure[] {
  const failures: Failure[] = [];
  for (const file of walkAdrs(root, failures)) {
    const adrPath = relative(root, file).split(sep).join("/");
    const lines = readLines(file);
    if (lines === null) {
      failures.push({ adr: adrPath, anchor: "unreadable ADR file" });
      continue;
    }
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
      if (spec !== undefined) failures.push(...checkSpec(root, adr, line, spec));
      for (const [, name, numbers] of text.matchAll(NAME_LINE)) {
        if (name === undefined || numbers === undefined) continue;
        const kind = anchorKind(root, name);
        if (kind === "prose") continue;
        if (kind === "missing") {
          failures.push({ adr: adr.path, line, anchor: `${name}:${numbers}` });
          continue;
        }
        const failure = checkPathLine(root, adr, line, name, numbers);
        if (failure !== null) failures.push(failure);
      }
    });
  }
  return failures;
}

function format(failure: Failure): string {
  return failure.line === undefined
    ? `${failure.adr}  ${failure.anchor}`
    : `${failure.adr}:${failure.line}  ${failure.anchor}`;
}

function main(argv: string[]): number {
  const flag = argv.indexOf("--root");
  const root = resolve(flag === -1 ? "." : (argv[flag + 1] ?? "."));
  const failures = checkAnchors(root);
  for (const failure of failures) console.log(format(failure));
  return failures.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
