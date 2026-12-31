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
 * - every `Spec:` line names a file under `docs/specs/` AND the non-empty
 *   `##`/`###`/`####` heading after `§`, which must be a real heading of that
 *   file — a heading-shaped line inside a fenced example is not one;
 * - every `name:numbers` occurrence — inside a code span, inside a longer code
 *   span, or bare in prose — is an anchor when the name resolves to an existing
 *   file inside this checkout: a root file (`AGENTS.md`, `Dockerfile`,
 *   `Makefile`), a nested path, or a dotted name. A file-like name that resolves
 *   to nothing is a broken anchor; a non-file-like name (`localhost:8787`,
 *   `12:30`, `kind: "shared-bot"`) is prose. Any extension, and none
 *   (`sandbox-image/Dockerfile`), counts. Every cited line and both endpoints of
 *   every range must be positive (`0`, `0,1` and `0–1` fail; `1,2–3` passes) and
 *   within the file. A path that escapes the checkout (`..`, an absolute path)
 *   is refused rather than read.
 * - `Supersedes:` / `Superseded-by:` header lines (`.agents/adr/README.md`
 *   § Header) name a bare relative ADR path, exist, and are reciprocal: every
 *   `Supersedes: B` on A needs `Superseded-by: A` on B and every
 *   `Superseded-by: B` on A needs `Supersedes: A` on B. Known contradictory
 *   active pairs must declare that relationship in both records.
 * - an active ADR cites source through a symbol name, not a `.ts`/`.tsx`
 *   `path:line` anchor: a line number in a moving source file drifts silently
 *   while still resolving; migration `.sql:line` anchors stay allowed because
 *   a migration line has no symbol name.
 * - records filed from 2026-11-16 on (filename date prefix) carry a `Spec:`
 *   header line; `Date:` headers are forbidden because the filename date is the
 *   only copy.
 * - an active (non-archived, no `Superseded-by:`) ADR never cites a D1 table
 *   that existed in `migrations/*.sql` and is absent from the final live table
 *   set (sequential CREATE / DROP / RENAME TO over the sorted migrations).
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
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const ADR_ROOT = join(".agents", "adr");

// Any `name:numbers` run on a line, with the character before the name kept so
// a URL or an attribute can be excluded. Whether the name is an anchor at all is
// decided in `anchorKind`, because shape alone cannot tell `Dockerfile:3` (a
// root file) from `localhost:8787` (a host and a port).
const NAME_LINE = /(?<![\w./@-])([\w.@-]+(?:[./][\w.@-]+)*):(\d+(?:[-–,]\d+)*)/g;

/** A name is file-like when its last segment looks like a file name. */
function looksLikeFile(name: string): boolean {
  const last = name.split("/").pop() ?? name;
  // A dotted segment is a file whatever its case; otherwise an uppercase
  // initial (`Dockerfile`, `Makefile`, `AGENTS`) is the only file-like shape.
  return last.includes(".") || /^[A-Z]/.test(last);
}

/**
 * A cited path's absolute target, or `null` when it is not a relative path that
 * stays inside `root`. An absolute path or any `..` segment is refused before
 * resolution, so a spelling such as `docs/specs/../deploy.md` cannot normalize
 * its way out of the tree it claims to live in.
 */
function resolveInTree(root: string, path: string): string | null {
  if (isAbsolute(path)) return null;
  if (path.split(/[\\/]/).includes("..")) return null;
  const target = resolve(root, path);
  const rel = relative(root, target);
  return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? null : target;
}

/** Whether a cited path stays inside the checkout it is resolved against. */
function escapesCheckout(root: string, path: string): boolean {
  return resolveInTree(root, path) === null;
}

/**
 * Whether a `Spec:` path is a file under `docs/specs/`. The prefix is compared
 * on the canonical target, never on the raw string.
 */
function insideSpecTree(root: string, path: string): boolean {
  const target = resolveInTree(root, path);
  if (target === null) return false;
  const rel = relative(resolve(root, SPEC_PREFIX), target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Whether a `name:numbers` run is an anchor, as one of three verdicts.
 *
 * - `anchor` — the name resolves to an existing file inside the checkout, at
 *   its root or below it, in which case its lines are checked;
 * - `missing` — the name is file-like but resolves to nothing (or escapes the
 *   checkout), which is a broken anchor rather than prose (`Dockerfile:999999`,
 *   `AGENTS.md:999999`, `../../x:1`);
 * - `prose` — anything else: `localhost:8787`, `12:30`, `kind: "shared-bot"`.
 */
function anchorKind(root: string, name: string): "anchor" | "missing" | "prose" {
  const fileLike = looksLikeFile(name);
  if (!fileLike && !name.includes("\"") && !name.includes("/")) return "prose";
  if (escapesCheckout(root, name)) return "missing";
  return lineCount(root, name) === null ? "missing" : "anchor";
}
const HEADING = /^(#{2,4})\s+(.*)$/;
// A CommonMark fence opener: up to three spaces, then a run of at least three
// backticks or tildes, then any info string. The closer is the same character,
// at least as long, and carries nothing but spaces — so a shorter delimiter
// inside a longer fence is example text, not the end of the block.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

interface FenceState {
  char: string;
  length: number;
}

/**
 * Advance a fence state over one line and say whether that line is a fence
 * delimiter (and therefore never content). A fence opens on any opener and
 * closes only on a matching, at-least-as-long run with no info string.
 */
function fenceStep(state: { open: FenceState | null }, line: string): boolean {
  const match = FENCE_OPEN.exec(line);
  if (state.open === null) {
    const run = match?.[1];
    if (run === undefined) return false;
    state.open = { char: run[0] ?? "`", length: run.length };
    return true;
  }
  const run = match?.[1];
  if (run === undefined) return false;
  const info = (match?.[2] ?? "").trim();
  if ((run[0] ?? "`") !== state.open.char || run.length < state.open.length || info !== "") return false;
  state.open = null;
  return true;
}
// The value is captured even when empty, so `Spec:` with nothing after it is a
// failure rather than a line that never matched.
const SPEC = /^Spec:(.*)$/;
const DATE_HEADER = /^Date:(.*)$/;
const SUPERSESSION = /^(Supersedes|Superseded-by):(.*)$/;
const SPEC_REQUIRED_FROM = "2026-11-16";

// Pairs whose active records contradicted one another before the supersession
// headers were added. Each pair must declare the relationship in both records;
// a pair is skipped when either file is absent so fixture trees stay small.
const KNOWN_SUPERSESSION_PAIRS: ReadonlyArray<readonly [string, string]> = [
  [
    "implemented/architecture/2026-12-01-standalone-task-page-shell.md",
    "implemented/feature/2026-12-10-install-claim-separation.md",
  ],
  [
    "implemented/architecture/2026-12-03-app-installation-confirmation.md",
    "implemented/feature/2026-12-10-install-claim-separation.md",
  ],
  [
    "implemented/feature/2026-12-17-shared-bot-visibility-and-credits-format.md",
    "implemented/feature/2026-12-24-free-shared-bot-eligibility-and-setup-admit.md",
  ],
  [
    "implemented/feature/2026-09-18-per-app-insights-only.md",
    "implemented/architecture/2026-12-05-d1-session-read-replication-policy.md",
  ],
  [
    "implemented/feature/2026-11-20-retire-install-claim.md",
    "implemented/feature/2026-12-10-install-claim-separation.md",
  ],
  [
    "implemented/feature/2026-11-15-derived-blocked-and-park.md",
    "implemented/architecture/2026-11-25-github-app-review-bot-split.md",
  ],
];

// A heading may itself carry a comma (`7.7 Publication journal, complete
// payload …`), so only a comma followed by a spec path starts a new entry.
const SPEC_SEPARATOR = /,\s*(?=[\w./@-]+\.md\b)/;

/** The one directory a `Spec:` line may cite (`.agents/adr/README.md` § Header). */
const SPEC_PREFIX = "docs/specs/";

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

interface SupersessionEdge {
  from: string;
  to: string;
  kind: "Supersedes" | "Superseded-by";
  line: number;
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
  try {
    readdirSync(dir, { withFileTypes: true });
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

/**
 * The `##`–`####` headings a reader can see: a fence opener (```` ` or `~~~`)
 * toggles the block, and a heading-shaped line inside one is an example, not a
 * section. One scan serves both the ADR body and the spec being cited.
 */
function headings(lines: string[]): string[] {
  const found: string[] = [];
  const fence: { open: FenceState | null } = { open: null };
  for (const line of lines) {
    if (fenceStep(fence, line)) continue;
    if (fence.open !== null) continue;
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
    // `.agents/adr/README.md` § Header fixes the form: a spec section, under
    // docs/specs. A runbook section is a different document class.
    const specLines = insideSpecTree(root, path) ? readLines(join(root, path)) : null;
    if (specLines === null || !headings(specLines).includes(heading)) {
      failures.push({ adr: adr.path, line, anchor: part });
    }
  }
  return failures;
}

function parseSupersession(
  root: string,
  adr: AdrFile,
  kind: "Supersedes" | "Superseded-by",
  value: string,
  line: number,
  failures: Failure[],
): SupersessionEdge | null {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.startsWith("<")) {
    failures.push({ adr: adr.path, line, anchor: `${kind}:` });
    return null;
  }
  const token = trimmed.split(/\s+/)[0]!;
  const nonRelative =
    token.includes("`") ||
    token.startsWith("/") ||
    token.startsWith(".agents/") ||
    token.startsWith("docs/") ||
    isAbsolute(token);
  if (nonRelative) {
    failures.push({ adr: adr.path, line, anchor: `${kind}: ${token} (must be a bare relative ADR path)` });
    return null;
  }
  const target = resolveInTree(root, join(dirname(adr.path), token));
  if (target === null) {
    failures.push({ adr: adr.path, line, anchor: `${kind}: ${token} (must be a bare relative ADR path)` });
    return null;
  }
  const rel = relative(root, target).split(sep).join("/");
  const adrRoot = ADR_ROOT.split(sep).join("/");
  if (!rel.startsWith(`${adrRoot}/`)) {
    failures.push({ adr: adr.path, line, anchor: `${kind}: ${token} (must point under ${adrRoot}/)` });
    return null;
  }
  if (readLines(target) === null) {
    failures.push({ adr: adr.path, line, anchor: `${kind}: ${rel} (missing ADR)` });
    return null;
  }
  return { from: adr.path, to: rel, kind, line };
}

/**
 * Check the header block before the first `##` heading: no `Date:`, a required
 * `Spec:` from the cutoff date on, and the supersession edges the reciprocity
 * pass pairs up.
 */
function checkHeader(
  root: string,
  adr: AdrFile,
  failures: Failure[],
  edges: SupersessionEdge[],
): { superseded: boolean } {
  const readme = `${ADR_ROOT.split(sep).join("/")}/README.md`;
  if (adr.path === readme) return { superseded: false };
  let superseded = false;
  let hasSpec = false;
  const fence: { open: FenceState | null } = { open: null };
  for (let index = 0; index < adr.lines.length; index += 1) {
    const text = adr.lines[index]!;
    const line = index + 1;
    if (fenceStep(fence, text)) continue;
    if (fence.open !== null) continue;
    if (/^##\s/.test(text)) break;
    if (DATE_HEADER.test(text)) failures.push({ adr: adr.path, line, anchor: "Date:" });
    if (SPEC.test(text)) hasSpec = true;
    const supersession = SUPERSESSION.exec(text);
    if (supersession !== null) {
      const kind = supersession[1] as "Supersedes" | "Superseded-by";
      if (kind === "Superseded-by") superseded = true;
      const edge = parseSupersession(root, adr, kind, supersession[2] ?? "", line, failures);
      if (edge !== null) edges.push(edge);
    }
  }
  const base = adr.path.split("/").pop() ?? adr.path;
  const dated = /^(\d{4}-\d{2}-\d{2})-/.exec(base);
  if (dated !== null && dated[1]! >= SPEC_REQUIRED_FROM && !hasSpec) {
    failures.push({ adr: adr.path, anchor: "missing Spec:" });
  }
  return { superseded };
}

function checkSupersessionPairs(edges: SupersessionEdge[], failures: Failure[]): void {
  for (const edge of edges) {
    const reciprocal = edge.kind === "Supersedes" ? "Superseded-by" : "Supersedes";
    const found = edges.some(
      (other) => other.from === edge.to && other.to === edge.from && other.kind === reciprocal,
    );
    if (!found) {
      failures.push({
        adr: edge.from,
        line: edge.line,
        anchor: `${edge.kind}: ${edge.to} (no reciprocal ${reciprocal})`,
      });
    }
  }
}

function checkKnownSupersessionPairs(
  root: string,
  edges: SupersessionEdge[],
  failures: Failure[],
): void {
  const adrRoot = ADR_ROOT.split(sep).join("/");
  for (const [left, right] of KNOWN_SUPERSESSION_PAIRS) {
    const a = `${adrRoot}/${left}`;
    const b = `${adrRoot}/${right}`;
    if (readLines(join(root, a)) === null || readLines(join(root, b)) === null) continue;
    const linked =
      (edges.some((edge) => edge.from === a && edge.to === b && edge.kind === "Supersedes") &&
        edges.some((edge) => edge.from === b && edge.to === a && edge.kind === "Superseded-by")) ||
      (edges.some((edge) => edge.from === b && edge.to === a && edge.kind === "Supersedes") &&
        edges.some((edge) => edge.from === a && edge.to === b && edge.kind === "Superseded-by"));
    if (!linked) {
      failures.push({
        adr: a,
        anchor: `known supersession pair with ${right} (missing reciprocal Supersedes:/Superseded-by:)`,
      });
    }
  }
}

/** D1 tables ever created by migrations and absent from the final live set. */
function droppedTableNames(root: string): Set<string> {
  const dir = join(root, "migrations");
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
  } catch {
    return new Set();
  }
  const live = new Set<string>();
  const ever = new Set<string>();
  const CREATE = /\bCREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?/gi;
  const DROP = /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?/gi;
  const RENAME = /\bALTER\s+TABLE\s+["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s+RENAME\s+TO\s+["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?/gi;
  for (const name of entries) {
    let sql: string;
    try {
      sql = readFileSync(join(dir, name), "utf8");
    } catch {
      continue;
    }
    sql = sql
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/--[^\n]*/g, " ")
      .replace(/'(?:[^']|'')*'/g, "''");
    for (const statement of sql.split(";")) {
      for (const match of statement.matchAll(CREATE)) {
        live.add(match[1]!);
        ever.add(match[1]!);
      }
      for (const match of statement.matchAll(DROP)) live.delete(match[1]!);
      for (const match of statement.matchAll(RENAME)) {
        live.delete(match[1]!);
        live.add(match[2]!);
        ever.add(match[2]!);
      }
    }
  }
  return new Set([...ever].filter((name) => !live.has(name)));
}

function checkSourceLineAnchors(active: Array<{ adr: AdrFile }>, failures: Failure[]): void {
  for (const { adr } of active) {
    const fence: { open: FenceState | null } = { open: null };
    adr.lines.forEach((text, index) => {
      if (fenceStep(fence, text)) return;
      if (fence.open !== null) return;
      for (const [, name, numbers] of text.matchAll(NAME_LINE)) {
        if (name === undefined || numbers === undefined) continue;
        if (!/\.(ts|tsx)$/i.test(name)) continue;
        failures.push({
          adr: adr.path,
          line: index + 1,
          anchor: `${name}:${numbers} (use a symbol name, not a source line)`,
        });
      }
    });
  }
}

function checkDroppedTables(
  root: string,
  active: Array<{ adr: AdrFile }>,
  failures: Failure[],
): void {
  const dropped = droppedTableNames(root);
  if (dropped.size === 0) return;
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_])(?:${[...dropped].sort((a, b) => b.length - a.length).join("|")})(?![A-Za-z0-9_])`,
  );
  for (const { adr } of active) {
    const fence: { open: FenceState | null } = { open: null };
    adr.lines.forEach((text, index) => {
      if (fenceStep(fence, text)) return;
      if (fence.open !== null) return;
      for (const match of text.matchAll(new RegExp(pattern.source, "g"))) {
        failures.push({ adr: adr.path, line: index + 1, anchor: `dropped table ${match[0]}` });
      }
    });
  }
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
  const edges: SupersessionEdge[] = [];
  const active: Array<{ adr: AdrFile }> = [];
  const adrRoot = ADR_ROOT.split(sep).join("/") + "/";
  for (const file of walkAdrs(root, failures)) {
    const adrPath = relative(root, file).split(sep).join("/");
    const lines = readLines(file);
    if (lines === null) {
      failures.push({ adr: adrPath, anchor: "unreadable ADR file" });
      continue;
    }
    const adr: AdrFile = { path: adrPath, lines };
    const { superseded } = checkHeader(root, adr, failures, edges);
    if (!adrPath.startsWith(`${adrRoot}archived/`) && adrPath !== `${adrRoot}README.md` && !superseded) {
      active.push({ adr });
    }
    const fence: { open: FenceState | null } = { open: null };
    lines.forEach((text, index) => {
      const line = index + 1;
      if (fenceStep(fence, text)) return;
      if (fence.open !== null) return;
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
  checkSupersessionPairs(edges, failures);
  checkKnownSupersessionPairs(root, edges, failures);
  checkSourceLineAnchors(active, failures);
  checkDroppedTables(root, active, failures);
  return failures.sort(
    (a, b) =>
      a.adr.localeCompare(b.adr) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      a.anchor.localeCompare(b.anchor),
  );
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
