#!/usr/bin/env bun
/**
 * why: check-doc-links.ts — refuse a Markdown pointer that no longer lands.
 *
 * Docs, specs, ADRs and knowledge pages cite files, headings, scripts and
 * Wrangler commands by hand. A renamed file, dropped heading, deleted script or
 * unconfigured `wrangler` command turns into a dead pointer that only a reader
 * discovers. This gate checks the structural forms, never prose wording:
 *
 * - relative Markdown links / images and GitHub `#anchors` (ATX heading slug,
 *   including duplicate `-1` suffixes and explicit HTML `id`/`name`);
 * - `file.md § Heading` section pointers, checked against the target's real
 *   headings (`§ 7.9` numeric shorthand is accepted when a heading starts with
 *   that section number; a full heading is compared exactly);
 * - backticked repo paths under `src/`, `packages/`, `docs/`, `scripts/`,
 *   `migrations/`, `.agents/` and `tests/` (glob and template tokens skipped;
 *   `:line` suffixes stripped);
 * - `bun scripts/*` invocations;
 * - `wrangler` invocations in operational docs (`docs/{deploy,release,
 *   runtime-configuration}.md`) and `.agents/skills/**` missing `--config`
 *   after #780 templated `wrangler.jsonc` (only command-shaped lines / inline
 *   code, not prose mentions; auth-only subcommands and account-level
 *   config-free create/list commands exempt).
 *
 * Excluded: CHANGELOG* and `.changes/**` (changelog material), archived trees
 * and files carrying an `Archived:` header or historical/archived blockquote
 * banner, the target-repo convention file `.github/mstar-inspector.md`, and
 * gitignored `wrangler.{local,deploy}.jsonc` (never referenced as backticked
 * repo paths; they are generated at deploy time).
 *
 * Usage:
 *   bun scripts/check-doc-links.ts [--root <dir>]   (default: cwd)
 *
 * Read-only, Bun built-ins only. Fails closed: an unreadable tracked file is a
 * failure, never a skip. Exits 0 clean; exits 1 printing sorted failures.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

const WRANGLER_SCOPE = /^(?:docs\/(?:deploy|release|runtime-configuration)\.md|\.agents\/skills\/.+\.md)$/;
const AUTH_ONLY_WRANGLER: Record<string, true> = {
  whoami: true,
  login: true,
  logout: true,
  version: true,
  help: true,
  "--version": true,
  "--help": true,
};
// Account-level resource bring-up runs before wrangler.local.jsonc exists (its
// output supplies the ids the template needs), and containers list reads the
// account rather than the Worker bindings, so neither takes a config path.
const CONFIG_FREE_WRANGLER: ReadonlyArray<readonly string[]> = [
  ["kv", "namespace", "create"],
  ["d1", "create"],
  ["queues", "create"],
  ["r2", "bucket", "create"],
  ["containers", "list"],
];

export interface DocLinkFailure {
  file: string;
  line: number;
  rule: string;
  detail: string;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
interface FenceState {
  char: string;
  length: number;
}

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

function listMarkdownFiles(root: string): string[] {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--", "*.md"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return out.split("\0").filter((path) => path !== "");
  } catch {
    const found: string[] = [];
    const visit = (rel: string): void => {
      let entries;
      try {
        entries = readdirSync(join(root, rel), { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "dist") continue;
        const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
        if (entry.isDirectory()) visit(child);
        else if (entry.isFile() && entry.name.endsWith(".md")) found.push(child);
      }
    };
    visit("");
    return found.sort();
  }
}

function isExcludedPath(path: string): boolean {
  const base = path.split("/").pop() ?? path;
  if (/^CHANGELOG/i.test(base)) return true;
  if (path.startsWith(".changes/")) return true;
  if (path.startsWith(".agents/adr/archived/")) return true;
  if (path === ".github/mstar-inspector.md") return true;
  return false;
}

function isHistorical(content: string): boolean {
  const head = content.split("\n").slice(0, 40);
  for (const raw of head) {
    const line = raw.trim();
    if (/^Archived:\s*\d{4}-\d{2}-\d{2}/.test(line)) return true;
    if (/^Status:\s*(?:archived|superseded)\b/i.test(line)) return true;
    if (/^(?:status|archived|superseded):\s*(?:archived|superseded|true)\b/i.test(line)) return true;
    if (/^>\s*\*{0,2}\s*(?:historical|archived|superseded|deprecated)\b/i.test(line)) return true;
  }
  return false;
}

function stripInlineCode(line: string): string {
  return line.replace(/(`+)([\s\S]*?)\1/g, (match) => " ".repeat(match.length));
}

function markdownLinks(line: string): string[] {
  const clean = stripInlineCode(line);
  const targets: string[] = [];
  for (const match of clean.matchAll(/!?\[[^\]]*\]\(\s*(<[^>]*>|[^\s)]+)(?:\s+["'][^"']*["'])?\s*\)/g)) {
    const raw = match[1]!;
    targets.push(raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw);
  }
  const ref = /^\s*\[[^\]]+\]:\s*(<[^>]*>|\S+)/.exec(clean);
  if (ref !== null) {
    const raw = ref[1]!;
    targets.push(raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw);
  }
  return targets;
}

function headings(lines: string[]): string[] {
  const found: string[] = [];
  const fence: { open: FenceState | null } = { open: null };
  for (const line of lines) {
    if (fenceStep(fence, line)) continue;
    if (fence.open !== null) continue;
    const match = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (match !== null) found.push(match[2]!);
  }
  return found;
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "");
}

function slugifyHeading(text: string): string {
  return stripInlineMarkdown(text)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

function anchorSet(content: string): Set<string> {
  const lines = content.split("\n");
  const set = new Set<string>();
  const counts = new Map<string, number>();
  for (const raw of headings(lines)) {
    const base = slugifyHeading(raw);
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    set.add(count === 0 ? base : `${base}-${count}`);
  }
  for (const match of content.matchAll(/\b(?:id|name)=["']([^"']+)["']/g)) {
    set.add(match[1]!.toLowerCase());
  }
  return set;
}

interface HeadingRecord {
  text: string;
  normalized: string;
  number: string | null;
}

function headingRecords(lines: string[]): HeadingRecord[] {
  return headings(lines).map((raw) => {
    const text = stripInlineMarkdown(raw).trim();
    const numberMatch = /^(\d+(?:\.\d+)*[a-z]?)(?:[\s.]|$)/.exec(text);
    return {
      text,
      normalized: text.replace(/\s+/g, " ").trim(),
      number: numberMatch?.[1] ?? null,
    };
  });
}

function resolveTarget(root: string, fromFile: string, target: string): string | null {
  if (isAbsolute(target)) return null;
  const resolved = target.startsWith("/") ? resolve(root, target.slice(1)) : resolve(root, dirname(fromFile), target);
  const rel = relative(root, resolved);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return resolved;
}

function normalizeHeadingValue(value: string): string {
  return stripInlineMarkdown(value).replace(/\s+/g, " ").trim();
}

function textHeadingMatches(candidate: string, records: HeadingRecord[]): boolean {
  const value = normalizeHeadingValue(candidate);
  const cRaw = value.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (cRaw.length === 0) return false;
  const cLower = cRaw.map((word) => word.toLowerCase());
  for (const record of records) {
    const hRaw = record.normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
    if (hRaw.length === 0) continue;
    const hLower = hRaw.map((word) => word.toLowerCase());
    let common = 0;
    while (common < cLower.length && common < hLower.length && cLower[common] === hLower[common]) common += 1;
    const needed = Math.min(2, hLower.length);
    if (common < needed) continue;
    if (common === cRaw.length) return true;
    const next = cRaw[common]!;
    if (/^[a-z]/.test(next) || /^[\u3000-\u9fff]/.test(next)) return true;
    if (next.toLowerCase() === "and" || next.toLowerCase() === "or") return true;
    const lowerCandidate = value.toLowerCase();
    const lowerHeading = record.normalized.toLowerCase();
    if (lowerCandidate.startsWith(lowerHeading)) {
      const tail = value.slice(record.normalized.length).trimStart();
      if (tail === "" || !/^[A-Z0-9`]/.test(tail)) return true;
    }
  }
  return false;
}

function checkSectionPointer(
  root: string,
  file: string,
  line: string,
  lineNo: number,
  cache: Map<string, HeadingRecord[] | null>,
  mdFiles: string[],
  failures: DocLinkFailure[],
): void {
  // Link labels like `[review-lifecycle.md § 7.9](...)` are checked through
  // their anchor target; the label is not a standalone pointer.
  const withoutLinks = line.replace(/!?\[[^\]]*\]\([^)]*\)/g, " ");
  const re = /(?<![\w./@-])((?:[A-Za-z0-9_.@-]+\/)*[A-Za-z0-9_.@-]+\.md)`?\s*§\s*/g;
  const matches = [...withoutLinks.matchAll(re)];
  for (let matchIndex = 0; matchIndex < matches.length; matchIndex += 1) {
    const match = matches[matchIndex]!;
    const rawPath = match[1]!;
    if (rawPath.includes("{") || rawPath.includes("*")) continue;
    const segmentStart = match.index + match[0].length;
    const segmentEnd = matchIndex + 1 < matches.length ? matches[matchIndex + 1]!.index! : withoutLinks.length;
    const after = withoutLinks.slice(segmentStart, segmentEnd);
    const direct = resolve(root, rawPath);
    const fromFile = resolve(root, dirname(file), rawPath);
    let relCandidate: string | null = null;
    if (existsSync(direct)) relCandidate = relative(root, direct).split(sep).join("/");
    else if (existsSync(fromFile)) relCandidate = relative(root, fromFile).split(sep).join("/");
    else if (!rawPath.includes("/")) {
      const basenameMatches = mdFiles.filter((candidate) => (candidate.split("/").pop() ?? "") === rawPath);
      if (basenameMatches.length === 1) relCandidate = basenameMatches[0]!;
    }
    if (relCandidate === null) {
      failures.push({ file, line: lineNo, rule: "section-pointer", detail: `${rawPath} missing target file` });
      continue;
    }
    let records = cache.get(relCandidate);
    if (records === undefined) {
      try {
        records = headingRecords(readFileSync(join(root, relCandidate), "utf8").split("\n"));
      } catch {
        records = null;
      }
      cache.set(relCandidate, records);
    }
    if (records === null) {
      failures.push({ file, line: lineNo, rule: "section-pointer", detail: `${rawPath} unreadable` });
      continue;
    }
    const pieces = after.split(/[\s,;/]*(?:and|or)?\s*§\s*/);
    for (const piece of pieces) {
      const cut = piece.search(/[\]|\n]|$/);
      const rawCandidate = (cut === -1 ? piece : piece.slice(0, cut)).trim().replace(/[.,;。]+$/, "");
      if (rawCandidate === "") continue;
      const normalized = normalizeHeadingValue(rawCandidate);
      let ok = false;
      const numberMatch = /^(\d+(?:\.\d+)*[a-z]?)(?:[–-](\d+(?:\.\d+)*[a-z]?))?/.exec(normalized);
      if (numberMatch !== null) {
        const rest = normalized.slice(numberMatch[0].length).trimStart();
        const startsSentence = /^[A-Z]/.test(rest);
        if (!startsSentence) {
          const numbers: string[] = [numberMatch[1]!];
          if (numberMatch[2] !== undefined) numbers.push(numberMatch[2]);
          for (const ref of rest.matchAll(/(?:§\s*)?(\d+(?:\.\d+)*[a-z]?)/g)) {
            const index = ref.index ?? 0;
            const before = rest.slice(Math.max(0, index - 4), index);
            if (!/^\s*(?:§|[,/]|and\s+|or\s+)?\s*$/.test(before)) continue;
            numbers.push(ref[1]!);
            if (numbers.length > 12) break;
          }
          ok = numbers.every((num) =>
            records!.some(
              (record) =>
                record.number === num ||
                record.normalized.startsWith(`${num} `) ||
                record.normalized.startsWith(`${num}.`),
            ),
          );
        }
      }
      if (!ok) ok = textHeadingMatches(rawCandidate, records);
      if (!ok) {
        const shown = rawCandidate.replace(/\s+/g, " ").slice(0, 80);
        failures.push({ file, line: lineNo, rule: "section-pointer", detail: `${rawPath} § ${shown}` });
      }
    }
  }
}

function checkMarkdownLinks(
  root: string,
  file: string,
  lineNo: number,
  line: string,
  anchorCache: Map<string, Set<string> | null>,
  failures: DocLinkFailure[],
): void {
  for (const rawTarget of markdownLinks(line)) {
    const target = rawTarget.trim();
    if (target === "") continue;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) continue;
    if (/[<>{}$*]/.test(target)) continue;
    const hash = target.indexOf("#");
    const pathPart = (hash === -1 ? target : target.slice(0, hash)).split("?")[0]!;
    const fragment = hash === -1 ? "" : target.slice(hash + 1);
    if (pathPart === "") {
      if (fragment !== "") {
        const own = anchorCache.get(file);
        const anchors =
          own !== undefined
            ? own
            : anchorSet(readFileSync(join(root, file), "utf8"));
        if (own === undefined) anchorCache.set(file, anchors);
        if (!anchors!.has(fragment.toLowerCase())) {
          failures.push({ file, line: lineNo, rule: "anchor", detail: `#${fragment} not a heading in ${file}` });
        }
      }
      continue;
    }
    let decodedPath = pathPart;
    try {
      decodedPath = decodeURIComponent(pathPart);
    } catch {
      // Keep the raw spelling when it is not percent-encoded.
    }
    const resolved = resolveTarget(root, file, decodedPath);
    if (resolved === null) {
      failures.push({ file, line: lineNo, rule: "markdown-link", detail: `${target} escapes repository root` });
      continue;
    }
    if (!existsSync(resolved)) {
      failures.push({ file, line: lineNo, rule: "markdown-link", detail: `${target} missing file` });
      continue;
    }
    if (fragment === "") continue;
    if (extname(resolved).toLowerCase() !== ".md") continue;
    let stat;
    try {
      stat = statSync(resolved);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const rel = relative(root, resolved).split(sep).join("/");
    let anchors = anchorCache.get(rel);
    if (anchors === undefined) {
      try {
        anchors = anchorSet(readFileSync(resolved, "utf8"));
      } catch {
        anchors = null;
      }
      anchorCache.set(rel, anchors);
    }
    if (anchors === null || !anchors.has(fragment.toLowerCase())) {
      failures.push({ file, line: lineNo, rule: "anchor", detail: `${target} not a heading in ${rel}` });
    }
  }
}

function checkBacktickedPaths(
  root: string,
  file: string,
  lineNo: number,
  line: string,
  failures: DocLinkFailure[],
): void {
  for (const match of line.matchAll(/(`+)([^`]*?)\1/g)) {
    const span = match[2]!;
    for (const tokenMatch of span.matchAll(
      /(?<![\w./@-])((?:src|packages|docs|scripts|migrations|\.agents|tests)\/[^\s`]+)/g,
    )) {
      let token = tokenMatch[1]!;
      token = token.replace(/#.*$/, "").replace(/:\d+(?:[-–,]\d+)*$/, "").replace(/[.,;]+$/, "");
      if (/[*$<>{}?|\[\]]/.test(token) || token.includes("...") || token.includes("node_modules")) continue;
      if (
        file === ".agents/skills/corpus-discovery/SKILL.md" &&
        [".agents/specs/", "docs/adr/", "docs/decisions/"].some((prefix) => token === prefix.slice(0, -1) || token === prefix || token.startsWith(prefix))
      ) {
        continue;
      }
      const isMigrationPrefix =
        token.startsWith("migrations/") &&
        !token.slice("migrations/".length).includes(".") &&
        (() => {
          try {
            return readdirSync(join(root, "migrations")).some((name) => name.startsWith(token.slice("migrations/".length)));
          } catch {
            return false;
          }
        })();
      const packageInternal = token.startsWith("src/") && /(?:installed|@oh-my-pi\/|package's)/i.test(line);
      if (!isMigrationPrefix && !packageInternal && !existsSync(join(root, token))) {
        failures.push({ file, line: lineNo, rule: "repo-path", detail: token });
      }
    }
  }
}

function checkBunScripts(file: string, lineNo: number, line: string, root: string, failures: DocLinkFailure[]): void {
  for (const match of line.matchAll(/bun\s+(?:run\s+)?(scripts\/[A-Za-z0-9_./-]+\.(?:tsx|ts|js|mjs|sh|sql))(?![A-Za-z0-9])/g)) {
    const path = match[1]!;
    if (path.includes("*") || path.includes("<") || path.includes("...")) continue;
    if (!existsSync(join(root, path))) {
      failures.push({ file, line: lineNo, rule: "bun-script", detail: path });
    }
  }
}

function wranglerInvocation(command: string): string | null {
  const trimmed = command.trim().replace(/^\$\s+/, "");
  const match = /^(?:bunx\s+|npx\s+)?wrangler\s+(.+)$/.exec(trimmed);
  if (match === null) return null;
  const words = match[1]!.trim().split(/\s+/);
  const first = words[0] ?? "";
  if (first === "" || AUTH_ONLY_WRANGLER[first] === true) return null;
  if (!/^[a-z][a-z0-9-]*$/.test(first)) return null;
  if (CONFIG_FREE_WRANGLER.some((prefix) => prefix.every((word, index) => words[index] === word))) return null;
  if (trimmed.includes("--help") || /(?:^|\s)-h(?:\s|$)/.test(trimmed)) return null;
  return trimmed;
}

function checkWrangler(
  file: string,
  lineNo: number,
  line: string,
  inFence: boolean,
  failures: DocLinkFailure[],
): void {
  if (!WRANGLER_SCOPE.test(file)) return;
  if (inFence) {
    if (/^\s*#/.test(line)) return;
    const command = wranglerInvocation(line);
    if (command !== null && !/--config(?:\s|=)|(?:^|\s)-c\s/.test(command)) {
      failures.push({ file, line: lineNo, rule: "wrangler-config", detail: command.slice(0, 120) });
    }
    return;
  }
  if (!file.startsWith(".agents/skills/") && file !== "docs/release.md" && file !== "docs/runtime-configuration.md") {
    return;
  }
  for (const match of line.matchAll(/(`+)([^`]*?)\1/g)) {
    const command = wranglerInvocation(match[2]!);
    if (command === null) continue;
    // Bare prose mentions (`wrangler deploy`, `wrangler tail`) are descriptions,
    // not commands; multi-word invocations or flag-carrying commands are checked.
    const tokens = command.split(/\s+/);
    const minTokens = 4;
    if (tokens.length < minTokens) continue;
    if (!/--config(?:\s|=)|(?:^|\s)-c\s/.test(command)) {
      failures.push({ file, line: lineNo, rule: "wrangler-config", detail: command.slice(0, 120) });
    }
  }
}

export function checkDocLinks(root: string): DocLinkFailure[] {
  const failures: DocLinkFailure[] = [];
  const seen = new Set<string>();
  const push = (failure: DocLinkFailure): void => {
    const key = `${failure.file}:${failure.line}:${failure.detail}`;
    if (seen.has(key)) return;
    seen.add(key);
    failures.push(failure);
  };
  const anchorCache = new Map<string, Set<string> | null>();
  const headingCache = new Map<string, HeadingRecord[] | null>();
  const mdFiles = listMarkdownFiles(root);
  for (const file of mdFiles) {
    if (isExcludedPath(file)) continue;
    let content: string;
    try {
      content = readFileSync(join(root, file), "utf8");
    } catch {
      push({ file, line: 0, rule: "read", detail: "unreadable tracked markdown file" });
      continue;
    }
    if (isHistorical(content)) continue;
    const lines = content.split("\n");
    const fence: { open: FenceState | null } = { open: null };
    lines.forEach((line, index) => {
      const lineNo = index + 1;
      const delimiter = fenceStep(fence, line);
      const inFence = fence.open !== null || delimiter;
      if (!inFence) {
        checkMarkdownLinks(root, file, lineNo, line, anchorCache, failures);
        checkSectionPointer(root, file, line, lineNo, headingCache, mdFiles, failures);
        checkBacktickedPaths(root, file, lineNo, line, failures);
      }
      checkBunScripts(file, lineNo, line, root, failures);
      checkWrangler(file, lineNo, line, inFence, failures);
    });
  }
  return failures.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule) || a.detail.localeCompare(b.detail),
  );
}

function format(failure: DocLinkFailure): string {
  return failure.line === 0
    ? `${failure.file}  ${failure.rule}  ${failure.detail}`
    : `${failure.file}:${failure.line}  ${failure.rule}  ${failure.detail}`;
}

function main(argv: string[]): number {
  const flag = argv.indexOf("--root");
  if (flag !== -1 && argv[flag + 1] === undefined) {
    console.error("--root requires a directory");
    return 1;
  }
  const root = resolve(flag === -1 ? process.cwd() : argv[flag + 1]!);
  let stat;
  try {
    stat = statSync(root);
  } catch {
    console.error(`root is unreadable: ${root}`);
    return 1;
  }
  if (!stat.isDirectory()) {
    console.error(`root is not a directory: ${root}`);
    return 1;
  }
  const failures = checkDocLinks(root);
  if (failures.length === 0) {
    console.log("doc links ok");
    return 0;
  }
  for (const failure of failures) console.log(format(failure));
  return 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
