/**
 * Runner-only finding grounding guard: drops review findings that cite
 * repository files which cannot exist in HEAD or the pinned PR diff.
 *
 * The grounded file set is HEAD files (git index, filesystem-walk fallback)
 * union paths named by `pr.diff` (including deleted and renamed old paths).
 * Anything that is not provably ungrounded is kept: URLs, package specifiers,
 * globs, shell commands, `Fix sketch` new-file proposals, and pathless
 * architectural findings never trigger a drop.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  filterTruncatedScopes,
  synthesizeReview,
  type MstarReviewFinding,
  type MstarReviewV1,
  type ScoringV2Signals,
} from "@mstar-harness/engine/review-qc";
import { PR_DIFF_PATH } from "../../shared/src/runtime";
import { logRunnerEvent } from "./logging";

export type DroppedFinding = { finding: MstarReviewFinding; paths: string[] };

export type GroundedFindingOutcome = {
  status: "grounded" | "unavailable";
  findings: MstarReviewFinding[];
  dropped: DroppedFinding[];
};

const SKIPPED_DIRECTORIES: Record<string, true> = { ".git": true, node_modules: true, ".omp": true };

const INCOMPLETE_REASON =
  "ungrounded findings dropped: cited paths not present in repository HEAD or diff";
const FALLBACK_UNSCANNED = "ungrounded finding citations";
const MAX_DROPPED_PATHS = 10;
const MAX_DROPPED_PATH_CHARS = 200;
const GIT_LS_FILES_TIMEOUT_MS = 5000;

/** Source-like extensions accepted for bare basename citations in Evidence. */
const KNOWN_EXTENSIONS: Record<string, true> = {
  ts: true,
  tsx: true,
  mts: true,
  cts: true,
  js: true,
  jsx: true,
  mjs: true,
  cjs: true,
  json: true,
  jsonc: true,
  md: true,
  mdx: true,
  css: true,
  scss: true,
  html: true,
  htm: true,
  vue: true,
  svelte: true,
  yml: true,
  yaml: true,
  toml: true,
  ini: true,
  sh: true,
  bash: true,
  zsh: true,
  py: true,
  rb: true,
  go: true,
  rs: true,
  java: true,
  kt: true,
  swift: true,
  c: true,
  h: true,
  cc: true,
  cpp: true,
  hpp: true,
  cs: true,
  php: true,
  sql: true,
  txt: true,
  lock: true,
  xml: true,
  svg: true,
  png: true,
  jpg: true,
  jpeg: true,
  gif: true,
  webp: true,
  ico: true,
  wasm: true,
  proto: true,
  graphql: true,
  gql: true,
};

/** Dotted product/runtime names that look like basenames but are not files. */
const AMBIGUOUS_BASENAMES: Record<string, true> = {
  "node.js": true,
  "next.js": true,
  "nuxt.js": true,
  "vue.js": true,
  "react.js": true,
  "three.js": true,
  "express.js": true,
  "d3.js": true,
  "chart.js": true,
  "socket.io": true,
};

const LEADING_WRAPPERS = /^[`"'(\s]+/;
const TRAILING_WRAPPERS = /[`"')\]},.;:\s]+$/;
const LINE_SUFFIX = /(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?(?::\d+)?)$/;
const LINE_RANGE_SUFFIX = /(?:#L(\d+)(?:-L?(\d+))?|:(\d+)(?:-(\d+))?(?::\d+)?)$/;
const IP_WITH_OPTIONAL_PORT = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/;

type LineRange = { lineStart: number; lineEnd: number };
type CandidateDetail = { path: string; lineRange: LineRange | null; source: "evidence" | "other" };

function parseLineRange(raw: string): LineRange | null {
  let value = stripMarkdownEmphasis(raw).trim();
  for (let i = 0; i < 3; i += 1) {
    const next = value.replace(LEADING_WRAPPERS, "").replace(TRAILING_WRAPPERS, "");
    if (next === value) break;
    value = next;
  }
  const match = LINE_RANGE_SUFFIX.exec(value);
  if (match === null) return null;
  const startRaw = match[1] ?? match[3];
  const endRaw = match[2] ?? match[4] ?? startRaw;
  if (startRaw === undefined || endRaw === undefined) return null;
  const lineStart = Number.parseInt(startRaw, 10);
  const lineEnd = Number.parseInt(endRaw, 10);
  if (!Number.isSafeInteger(lineStart) || !Number.isSafeInteger(lineEnd)) return null;
  if (lineStart < 1 || lineEnd < lineStart) return null;
  return { lineStart, lineEnd };
}

function basenameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

/** Strip a worktree-absolute prefix (raw or realpath-normalized) to a relative path. */
function stripWorktreePrefix(raw: string, worktreePath: string): string | null {
  if (worktreePath === "") return null;
  const prefixes = new Set<string>();
  const add = (candidate: string): void => {
    const trimmed = candidate.replace(/\/+$/, "");
    if (trimmed !== "") prefixes.add(trimmed);
  };
  add(worktreePath);
  try {
    add(realpathSync(worktreePath));
  } catch {
    // Missing worktree: only the raw prefix is available.
  }
  for (const prefix of prefixes) {
    if (raw.startsWith(`${prefix}/`)) return raw.slice(prefix.length + 1);
  }
  return null;
}

/** Normalize a cited path to a repo-relative POSIX path, or null if it is not one. */
function normalizeCitation(raw: string, worktreePath?: string): string | null {
  let value = raw.trim();
  for (let i = 0; i < 3; i += 1) {
    const next = value.replace(LEADING_WRAPPERS, "").replace(TRAILING_WRAPPERS, "");
    if (next === value) break;
    value = next;
  }
  if (IP_WITH_OPTIONAL_PORT.test(value)) return null;
  if (worktreePath !== undefined && worktreePath !== "" && value.startsWith("/")) {
    const stripped = stripWorktreePrefix(value, worktreePath);
    if (stripped !== null) value = stripped;
  }
  for (let i = 0; i < 2 && LINE_SUFFIX.test(value); i += 1) {
    value = value.replace(LINE_SUFFIX, "").replace(TRAILING_WRAPPERS, "");
  }
  if (value === "") return null;
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return null;
  if (value.includes("://")) return null;
  if (/^[A-Za-z]:/.test(value)) return null;
  if (IP_WITH_OPTIONAL_PORT.test(value)) return null;
  value = value.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  const segments = value.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0 || segments.includes("..")) return null;
  return segments.join("/");
}

/** Normalize a path that came from git ls-files, a directory walk, or pr.diff. */
function normalizeRepoPath(raw: string): string | null {
  let value = raw.replace(/\\/g, "/").trim();
  value = value.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  if (value === "") return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  const segments = value.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0 || segments.includes("..")) return null;
  return segments.join("/");
}

function walkRepoFiles(root: string): { files: Set<string>; complete: boolean } {
  const files = new Set<string>();
  let complete = true;
  const visit = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      complete = false;
      return;
    }
    for (const entry of entries) {
      if (SKIPPED_DIRECTORIES[entry.name] === true) continue;
      const full = join(dir, entry.name);
      let stats;
      try {
        stats = lstatSync(full);
      } catch {
        complete = false;
        continue;
      }
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) {
        visit(full);
        continue;
      }
      if (!stats.isFile()) continue;
      const normalized = normalizeRepoPath(relative(root, full).split(sep).join("/"));
      if (normalized !== null) files.add(normalized);
    }
  };
  visit(root);
  return { files, complete };
}

function gitTrackedFiles(root: string): Set<string> | null {
  if (!existsSync(join(root, ".git"))) return null;
  try {
    const proc = Bun.spawnSync(["git", "-C", root, "ls-files", "-z"], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: GIT_LS_FILES_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    if (proc.exitCode !== 0) return null;
    const files = new Set<string>();
    for (const raw of proc.stdout.toString().split("\0")) {
      if (raw === "") continue;
      const normalized = normalizeRepoPath(raw);
      if (normalized !== null) files.add(normalized);
    }
    return files.size > 0 ? files : null;
  } catch {
    return null;
  }
}

function parseDiffPaths(text: string): Set<string> {
  const paths = new Set<string>();
  const add = (raw: string, prefix?: "a" | "b"): void => {
    let value = raw.trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    if (value === "/dev/null") return;
    if (prefix !== undefined && value.startsWith(`${prefix}/`)) value = value.slice(2);
    const normalized = normalizeRepoPath(value);
    if (normalized !== null) paths.add(normalized);
  };
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.startsWith("diff --git ")) {
      const rest = line.slice("diff --git ".length);
      const match = /^"?a\/(.+?)"?\s+"?b\/(.+?)"?$/.exec(rest);
      if (match !== null) {
        add(match[1] ?? "", "a");
        add(match[2] ?? "", "b");
      }
      continue;
    }
    if (line.startsWith("--- ") && (lines[i + 1] ?? "").startsWith("+++ ")) {
      const oldRaw = line.slice(4).split("\t")[0] ?? "";
      const newRaw = (lines[i + 1] ?? "").slice(4).split("\t")[0] ?? "";
      add(oldRaw, "a");
      add(newRaw, "b");
      i += 1;
      continue;
    }
    const renameMatch = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
    if (renameMatch !== null) add(renameMatch[1] ?? "");
  }
  return paths;
}

export function buildGroundedFileSet(
  worktreePath: string,
  diffPath?: string,
): { files: Set<string>; readable: boolean } {
  const files = new Set<string>();
  let scanComplete = true;
  if (worktreePath !== "") {
    let isDirectory = false;
    try {
      isDirectory = statSync(worktreePath).isDirectory();
    } catch (error) {
      // A missing worktree may still be grounded by the diff; other stat errors are partial scans.
      const missing =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT";
      if (!missing) scanComplete = false;
    }
    if (isDirectory) {
      const gitFiles = gitTrackedFiles(worktreePath);
      if (gitFiles !== null) {
        for (const file of gitFiles) files.add(file);
      } else {
        const walked = walkRepoFiles(worktreePath);
        scanComplete = walked.complete;
        for (const file of walked.files) files.add(file);
      }
    }
  }
  const candidate = diffPath ?? Bun.env.MSTAR_REVIEW_DIFF_PATH ?? PR_DIFF_PATH;
  try {
    const diffText = readFileSync(candidate, "utf8");
    for (const path of parseDiffPaths(diffText)) files.add(path);
  } catch {
    // Diff missing or unreadable: repository files alone may still ground findings.
  }
  return { files, readable: scanComplete && files.size > 0 };
}

type Section = { label: string | null; lines: string[] };

const BOLD_HEADER = /^\s*(?:[-*]\s+)?\*\*([^*]+?)(:?)\*\*\s*(:?)\s?(.*)$/;
const PLAIN_SUGGESTED = /^\s*(?:[-*]\s+)?Suggested\s*:\s?(.*)$/i;
const SKIPPED_SECTION = /^(?:fix(?:es)?\b|suggest(?:ed|ions?)?\b|recommend(?:ations?)?\b|remediat(?:ions?)?\b|propos(?:ed|als?)\b)/i;

function parseSections(body: string): Section[] {
  const sections: Section[] = [];
  let current: Section = { label: null, lines: [] };
  sections.push(current);
  for (const line of body.split(/\r?\n/)) {
    const bold = BOLD_HEADER.exec(line);
    if (bold !== null && (bold[2] === ":" || bold[3] === ":")) {
      const rawLabel = (bold[1] ?? "").trim();
      const label = rawLabel.endsWith(":") ? rawLabel.slice(0, -1).trim() : rawLabel;
      current = { label, lines: [bold[4] ?? ""] };
      sections.push(current);
      continue;
    }
    const plain = PLAIN_SUGGESTED.exec(line);
    if (plain !== null) {
      current = { label: "Suggested", lines: [plain[1] ?? ""] };
      sections.push(current);
      continue;
    }
    current.lines.push(line);
  }
  return sections;
}


type Token = { token: string; quoted: boolean };

/** Tool names that are never ordinary prose: any following token starts a command span. */
const PURE_COMMAND_WORDS: Record<string, true> = {
  bun: true,
  bunx: true,
  npm: true,
  npx: true,
  yarn: true,
  pnpm: true,
  git: true,
  tsc: true,
  tsx: true,
  vitest: true,
  jest: true,
  mocha: true,
  playwright: true,
  turbo: true,
  eslint: true,
  prettier: true,
  cargo: true,
  rustc: true,
  pytest: true,
  python: true,
  python3: true,
  pip: true,
  uv: true,
  deno: true,
  go: true,
  make: true,
  sh: true,
  bash: true,
  zsh: true,
  rg: true,
  grep: true,
  sed: true,
  awk: true,
  curl: true,
  wget: true,
  docker: true,
  kubectl: true,
  gh: true,
  rm: true,
  cp: true,
  mv: true,
  mkdir: true,
  ls: true,
  jq: true,
  chmod: true,
  ln: true,
  wc: true,
  xargs: true,
  tar: true,
  zip: true,
  unzip: true,
  printf: true,
  nx: true,
  vite: true,
  poetry: true,
};

/** Words that are also ordinary English: only a command-like tail starts a span. */
const AMBIGUOUS_COMMAND_WORDS: Record<string, true> = {
  export: true,
  find: true,
  echo: true,
  touch: true,
  cat: true,
  node: true,
  diff: true,
  sort: true,
  head: true,
  tail: true,
  env: true,
};

const COMMAND_FLAG = /^--?[A-Za-z]/;
const SHELL_OPERATOR = /(?:>>?|<<?|\|)|^&&?$/;

/** True when the token after an ambiguous word looks like an argument, not prose. */
function isCommandArgumentLike(token: string): boolean {
  const bare = token.replace(/^[`"'(\[]+/, "").replace(/[`"')\]},.;:]+$/, "");
  if (bare === "") return false;
  if (bare.startsWith("-")) return true;
  if (bare === "." || bare === ".." || bare.startsWith("/")) return true;
  if (bare.includes("/")) return true;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(bare)) return true;
  return /\.[A-Za-z0-9]+$/.test(bare);
}

function isCommandStart(token: string, next: string | undefined, rest: readonly string[] = []): boolean {
  if (token === "$") return next !== undefined && next !== "";
  if (next === undefined || next === "") return false;
  const lower = token.toLowerCase();
  if (PURE_COMMAND_WORDS[lower] === true) return true;
  if (AMBIGUOUS_COMMAND_WORDS[lower] !== true) return false;
  if (isCommandArgumentLike(next)) return true;
  return rest.some((piece) => COMMAND_FLAG.test(piece) || SHELL_OPERATOR.test(piece));
}

function looksLikeShellCommand(inner: string): boolean {
  const trimmed = inner.trim();
  if (!/\s/.test(trimmed)) return false;
  const words = trimmed.split(/\s+/);
  const first = (words[0] ?? "").replace(/^[(\[]+/, "");
  const second = words[1];
  if (second === undefined) return false;
  return isCommandStart(first, second, words.slice(2));
}

function stripCommandsInClause(clause: string): string {
  const pieces = clause.split(/(\s+)/);
  let out = "";
  let skipping = false;
  for (let i = 0; i < pieces.length; i += 1) {
    const piece = pieces[i] ?? "";
    if (piece.trim() === "") {
      if (!skipping) out += piece;
      continue;
    }
    if (!skipping) {
      const bare = piece.replace(/^[(\[]+/, "").replace(/[.,;:)\]]+$/, "");
      const next = pieces[i + 2];
      const rest = pieces.slice(i + 2).filter((part) => part.trim() !== "");
      if (isCommandStart(bare, next === undefined ? undefined : next.trim(), rest)) {
        skipping = true;
        continue;
      }
      out += piece;
      continue;
    }
    if (/[.!?][)\]`"']*$/.test(piece)) skipping = false;
  }
  return out;
}

function stripShellCommandSpans(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) =>
      line
        .split(";")
        .map((clause) => stripCommandsInClause(clause))
        .join(";"),
    )
    .join("\n");
}

function tokensFromText(text: string): Token[] {
  const tokens: Token[] = [];
  // Strip complete command spans (including backticked arguments) before extracting code spans.
  const remainder = stripShellCommandSpans(text).replace(/`([^`\n]+)`/g, (_match, inner: string) => {
    const token = inner.trim();
    if (token !== "" && !looksLikeShellCommand(token)) tokens.push({ token, quoted: true });
    return " ";
  });
  for (const raw of remainder.split(/[\s,;()<>"'|]+/)) {
    const token = raw.trim();
    if (token !== "") tokens.push({ token, quoted: false });
  }
  return tokens;
}

function stripMarkdownEmphasis(raw: string): string {
  let token = raw.trim();
  for (let i = 0; i < 2; i += 1) {
    if (token.startsWith("**") && token.endsWith("**") && token.length > 4) {
      token = token.slice(2, -2).trim();
    } else if (token.startsWith("*") && token.endsWith("*") && token.length > 2) {
      token = token.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return token;
}

const VERSION_TOKEN = /^[~^]?v?\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?$/;

/**
 * Turn one raw token into a concrete repo-relative file citation, or null when
 * the token is prose, a URL, a package specifier, a glob, or a command.
 * `strict` only accepts slash-qualified `path/to/file.ext` (used outside the
 * Evidence section); `evidence` also accepts dotted basenames such as
 * `prompts.cjs` and `release-it.conf.cjs:40`.
 */
function classifyCitation(
  raw: string,
  quoted: boolean,
  mode: "evidence" | "strict",
  worktreePath: string,
): string | null {
  const token = stripMarkdownEmphasis(raw);
  if (token === "") return null;
  if (/[\u0000-\u001f\u007f\s]/.test(token)) return null;
  if (token.includes("://") || /^(?:https?|ftp|mailto|file):/i.test(token)) return null;
  if (token.startsWith("@") || token.startsWith("$")) return null;
  if (/[*?{}[\]]/.test(token)) return null;
  if (VERSION_TOKEN.test(token)) return null;
  if (IP_WITH_OPTIONAL_PORT.test(token)) return null;
  const hasLine = LINE_SUFFIX.test(token);
  const path = normalizeCitation(token, worktreePath);
  if (path === null) return null;
  if (path.includes("://") || path.startsWith("@") || /[*?{}[\]]/.test(path)) return null;
  const slash = path.lastIndexOf("/");
  const basename = slash === -1 ? path : path.slice(slash + 1);
  // Non-alphabetic extensions (release/2.0, node/20.11) are version strings, not source files.
  const extension = /\.([A-Za-z][A-Za-z0-9]*)$/.exec(basename)?.[1]?.toLowerCase();
  if (extension === undefined) return null;
  if (slash === -1) {
    if (AMBIGUOUS_BASENAMES[basename.toLowerCase()] === true) return null;
    if (mode === "strict") return null;
    if (hasLine) return path;
    if (KNOWN_EXTENSIONS[extension] !== true) return null;
    if (!quoted && !/^[a-z0-9][a-z0-9._-]*$/.test(basename)) return null;
    return path;
  }
  return path;
}

/** True when a non-empty file_path is not a repository path shape and must fall through to Evidence. */
function isNonRepoFilePath(raw: string, worktreePath: string): boolean {
  const value = raw.trim();
  if (value === "") return false;
  if (value.includes("://") || /^(?:https?|ftp|mailto|file):/i.test(value)) return true;
  if (/[*?{}[\]]/.test(value)) return true;
  if (value.startsWith("@") || value.startsWith("$")) return true;
  if (/\s/.test(value)) return true;
  if (/^[A-Za-z]:/.test(value)) return true;
  if (value.startsWith("/")) return stripWorktreePrefix(value, worktreePath) === null;
  if (!value.includes("/")) {
    const withoutLine = value.replace(LINE_SUFFIX, "");
    const extension = /\.([A-Za-z0-9]+)$/.exec(basenameOf(withoutLine))?.[1]?.toLowerCase();
    if (extension === undefined) return true;
  }
  return false;
}

function isGroundedPath(
  path: string,
  files: ReadonlySet<string>,
  basenames: ReadonlySet<string>,
): boolean {
  if (files.has(path)) return true;
  if (!path.includes("/") && basenames.has(path)) return true;
  if ((path.startsWith("a/") || path.startsWith("b/")) && files.has(path.slice(2))) return true;
  return false;
}

function resolveCanonicalPath(
  path: string,
  files: ReadonlySet<string>,
  basenameToUnique: ReadonlyMap<string, string | null>,
): string | null {
  if (files.has(path)) return path;
  if (!path.includes("/")) return basenameToUnique.get(path) ?? null;
  if ((path.startsWith("a/") || path.startsWith("b/")) && files.has(path.slice(2))) {
    return path.slice(2);
  }
  return null;
}

function resolveFallbackCitation(
  candidateDetails: readonly CandidateDetail[],
  files: ReadonlySet<string>,
  basenameToUnique: ReadonlyMap<string, string | null>,
): { path: string; lineRange: LineRange | null } | null {
  for (const candidate of candidateDetails) {
    const canonical = resolveCanonicalPath(candidate.path, files, basenameToUnique);
    if (canonical !== null) return { path: canonical, lineRange: candidate.lineRange };
  }
  return null;
}

function enrichFinding(
  finding: MstarReviewFinding,
  resolved: { path: string; lineRange: LineRange | null },
): MstarReviewFinding {
  const next: MstarReviewFinding = { ...finding, file_path: resolved.path };
  if (finding.line_start == null && resolved.lineRange !== null) {
    if (finding.line_end == null) {
      next.line_start = resolved.lineRange.lineStart;
      next.line_end = resolved.lineRange.lineEnd;
    } else if (resolved.lineRange.lineStart <= finding.line_end) {
      next.line_start = resolved.lineRange.lineStart;
    }
  }
  return next;
}

function extractFindingCitations(
  finding: MstarReviewFinding,
  worktreePath: string,
): {
  explicit: string | null;
  candidates: string[];
  candidateDetails: CandidateDetail[];
} {
  const explicit =
    typeof finding.file_path === "string" && finding.file_path.trim() !== "" ? finding.file_path : null;
  const evidenceTokens: Token[] = [];
  const otherTexts: string[] = [];
  for (const section of parseSections(finding.body)) {
    const label = section.label ?? "";
    if (label.toLowerCase() === "evidence") {
      evidenceTokens.push(...tokensFromText(section.lines.join("\n")));
    } else if (!SKIPPED_SECTION.test(label.trim())) {
      otherTexts.push(section.lines.join("\n"));
    }
  }
  otherTexts.push(finding.title);
  const byPath = new Map<string, CandidateDetail>();
  const candidates: string[] = [];
  const candidateDetails: CandidateDetail[] = [];
  const push = (path: string | null, rawToken: string, source: "evidence" | "other"): void => {
    if (path === null) return;
    const lineRange = parseLineRange(rawToken);
    const existing = byPath.get(path);
    if (existing !== undefined) {
      if (existing.lineRange === null && lineRange !== null && existing.source === source) {
        existing.lineRange = lineRange;
      }
      return;
    }
    const detail: CandidateDetail = { path, lineRange, source };
    byPath.set(path, detail);
    candidates.push(path);
    candidateDetails.push(detail);
  };
  for (const { token, quoted } of evidenceTokens) {
    push(classifyCitation(token, quoted, "evidence", worktreePath), token, "evidence");
  }
  for (const { token, quoted } of tokensFromText(otherTexts.join("\n"))) {
    push(classifyCitation(token, quoted, "strict", worktreePath), token, "other");
  }
  return { explicit, candidates, candidateDetails };
}

export function groundFindings(
  findings: readonly MstarReviewFinding[],
  opts: { worktreePath: string; diffPath?: string },
): GroundedFindingOutcome {
  const { files, readable } = buildGroundedFileSet(opts.worktreePath, opts.diffPath);
  if (!readable) return { status: "unavailable", findings: [...findings], dropped: [] };
  const basenames = new Set<string>();
  const basenameToUnique = new Map<string, string | null>();
  const directories = new Set<string>();
  for (const file of files) {
    const base = basenameOf(file);
    basenames.add(base);
    basenameToUnique.set(base, basenameToUnique.has(base) ? null : file);
    for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
      directories.add(file.slice(0, slash));
    }
  }
  const kept: MstarReviewFinding[] = [];
  const dropped: DroppedFinding[] = [];
  for (const finding of findings) {
    const { explicit: rawExplicit, candidates, candidateDetails } = extractFindingCitations(
      finding,
      opts.worktreePath,
    );
    if (rawExplicit !== null) {
      const normalized = normalizeCitation(rawExplicit, opts.worktreePath);
      const grounded =
        normalized !== null &&
        (isGroundedPath(normalized, files, basenames) || directories.has(normalized));
      if (grounded) {
        kept.push(finding);
        continue;
      }
      if (!isNonRepoFilePath(rawExplicit, opts.worktreePath)) {
        const paths = [rawExplicit];
        for (const detail of candidateDetails) {
          if (paths.includes(detail.path)) continue;
          if (isGroundedPath(detail.path, files, basenames) || directories.has(detail.path)) continue;
          paths.push(detail.path);
        }
        dropped.push({ finding, paths });
        continue;
      }
    }
    if (
      candidates.length > 0 &&
      candidates.every((path) => !isGroundedPath(path, files, basenames))
    ) {
      dropped.push({ finding, paths: candidates });
      continue;
    }
    if (rawExplicit === null) {
      const fallback = resolveFallbackCitation(candidateDetails, files, basenameToUnique);
      if (fallback !== null) {
        kept.push(enrichFinding(finding, fallback));
        continue;
      }
    }
    kept.push(finding);
  }
  return { status: "grounded", findings: kept, dropped };
}


const STABLE_FINDING_ID = /\b[A-Za-z][A-Za-z0-9]*-\d+\b/g;

// Omit summaries that narrate a dropped finding so the report seat cannot repeat it.
function summaryReferencesDropped(
  summary: string,
  dropped: readonly DroppedFinding[],
  worktreePath: string,
): boolean {
  const haystack = summary.toLowerCase();
  for (const { finding, paths } of dropped) {
    const refs: string[] = [finding.title];
    for (const match of finding.title.matchAll(STABLE_FINDING_ID)) refs.push(match[0]);
    for (const raw of [finding.file_path ?? "", ...paths]) {
      const trimmed = raw.trim();
      if (trimmed === "") continue;
      refs.push(trimmed);
      const normalized = normalizeCitation(trimmed, worktreePath);
      if (normalized === null) continue;
      refs.push(normalized);
      const unprefixed =
        normalized.startsWith("a/") || normalized.startsWith("b/") ? normalized.slice(2) : normalized;
      refs.push(unprefixed);
      const base = basenameOf(unprefixed);
      if (base.includes(".") || base.length > 3) refs.push(base);
    }
    for (const raw of refs) {
      const needle = raw.trim().toLowerCase();
      if (needle !== "" && haystack.includes(needle)) return true;
    }
  }
  return false;
}

function boundedDroppedPaths(dropped: readonly DroppedFinding[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of dropped) {
    for (const raw of entry.paths) {
      const bounded = raw.replace(/\s+/g, " ").trim().slice(0, MAX_DROPPED_PATH_CHARS);
      if (bounded === "" || seen.has(bounded)) continue;
      seen.add(bounded);
      out.push(bounded);
      if (out.length >= MAX_DROPPED_PATHS) return out;
    }
  }
  return out;
}

/** Only carry coverage entries the engine's synthesizeReview accepts. */
function validCoverageFields(
  envelope: MstarReviewV1,
): Pick<MstarReviewV1, "coverage_notes" | "truncated_scopes"> {
  const out: Pick<MstarReviewV1, "coverage_notes" | "truncated_scopes"> = {};
  const notes = envelope.coverage_notes?.filter((entry) => typeof entry === "string" && entry.trim() !== "");
  if (notes !== undefined && notes.length > 0) out.coverage_notes = notes;
  const scopes = filterTruncatedScopes(
    envelope.truncated_scopes?.filter(
      (entry) => typeof entry === "string" && entry.trim() !== "" && !/[\r\n]/.test(entry),
    ) ?? [],
  );
  if (scopes.length > 0) out.truncated_scopes = scopes;
  return out;
}

export function applyFindingGrounding(
  envelope: MstarReviewV1,
  opts: { worktreePath: string; diffPath?: string; scoring?: ScoringV2Signals },
): MstarReviewV1 {
  const outcome = groundFindings(envelope.findings, opts);
  const enriched =
    outcome.findings.length !== envelope.findings.length ||
    outcome.findings.some((finding, index) => finding !== envelope.findings[index]);
  if (outcome.dropped.length === 0 && !enriched) return envelope;
  const coverageFields = validCoverageFields(envelope);
  if (outcome.dropped.length === 0) {
    return synthesizeReview({
      findings: outcome.findings,
      ...(envelope.summary_md !== undefined ? { summary_md: envelope.summary_md } : {}),
      ...(envelope.target !== undefined ? { target: envelope.target } : {}),
      ...(envelope.incomplete !== undefined ? { incomplete: envelope.incomplete } : {}),
      ...coverageFields,
      ...(opts.scoring === undefined ? {} : { scoring: opts.scoring }),
    });
  }
  const blockingCount = outcome.dropped.filter(
    (entry) => entry.finding.mergeClass === "must-fix" || entry.finding.mergeClass === "should-fix",
  ).length;
  const droppedPaths = boundedDroppedPaths(outcome.dropped);
  logRunnerEvent({
    event: "ungrounded_findings_dropped",
    count: outcome.dropped.length,
    blockingCount,
    droppedPaths,
  });
  const kept = outcome.findings;
  const needsIncomplete = blockingCount > 0 || (envelope.findings.length > 0 && kept.length === 0);
  const incomplete =
    envelope.incomplete ??
    (needsIncomplete
      ? {
          reason: INCOMPLETE_REASON,
          unscanned: droppedPaths.length > 0 ? droppedPaths : [FALLBACK_UNSCANNED],
        }
      : undefined);
  const safeSummary =
    envelope.summary_md !== undefined &&
    !summaryReferencesDropped(envelope.summary_md, outcome.dropped, opts.worktreePath)
      ? envelope.summary_md
      : undefined;
  return synthesizeReview({
    findings: kept,
    ...(safeSummary !== undefined ? { summary_md: safeSummary } : {}),
    ...(envelope.target !== undefined ? { target: envelope.target } : {}),
    ...(incomplete !== undefined ? { incomplete } : {}),
    ...coverageFields,
    ...(opts.scoring === undefined
      ? {}
      : {
          scoring:
            incomplete !== undefined && opts.scoring.incomplete === undefined
              ? { ...opts.scoring, incomplete }
              : opts.scoring,
        }),
  });
}
